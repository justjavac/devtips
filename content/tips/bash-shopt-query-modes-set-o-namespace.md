---
title: shopt 查询模式与 set -o 命名空间鸿沟实测
slug: bash-shopt-query-modes-set-o-namespace
summary: 实测 shopt 的 -p/-q/-pq 返回码、多选项与逻辑、[[ -o 跨表静默假值与快照重放。
category: bash-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-08-07'
publishedAt: '2026-08-07'
tags:
- bash
- shopt
- shell
- builtin
---

本文实测 Bash 内建命令 `shopt` 的查询输出模式与退出码契约、多选项组合逻辑、`set -o` 与 `set +o` 列表格式，以及它们和 `[[ -o` 条件测试之间的选项命名空间鸿沟。

写 Shell 脚本时最坑人的往往不是命令报错，而是命令安安静静地返回了一个符合你预期字面、却不符合你预期语义的数字。最典型的两个例子：一是 `shopt -p` 看起来只是把开关状态打印成可重放命令，你会以为打印成功退出码就该是 0，实际上选项处于关闭状态时它同样返回 1；二是 `[[ -o cmdhist ]]` 这种写法看起来像是在检查 `shopt` 的 `cmdhist` 开关，实际上它查的是另一张 `set -o` 选项表，而且遇到不认识的选项名既不往 stderr 报错也不打印任何提示，只是恒返回 1（假）。本篇用纯接口夹具把这两类「静默说谎」的行为逐一钉死。

全篇选用 `cmdhist`、`lithist`、`extquote`、`globasciiranges` 和 `localvar_unset` 五个中性选项作为纯标志位测试夹具，只查询它们的开关状态和返回码，完全不展开这些选项各自的业务展开效果（例如通配展开行为已有专文实测），也不涉及 `SHELLOPTS` 或 `BASHOPTS` 环境变量的跨进程镜像传递机制。所有开关切换都放在子 shell 里执行并先显式设定初态，不依赖脚本启动时的默认状态，也不在顶层开启 `set -e`，避免大量返回 1 的状态查询把测试脚本自己提前杀掉。

由于 Bash 5.3.20（Cygwin 构建）和 Git Bash 5.2.26（MSYS 构建）在默认人类可读列表里的空格补齐列宽不同——实测前者选项名后有 13 个空格再接 Tab，后者是 8 个空格再接 Tab——所有跨端断言都不写死空格个数，而是验证输出包含 Tab 且最后一个 Tab 之后的字段精确等于 `on` 或 `off`。本文的 `.basic.sh`、`.adv.sh` 和 `coreCode` 都已在两个 Bash 版本下各连跑多轮，确认退出码为 0、外层 stderr 为空且 stdout 跨端逐字节完全一致。

## 操作与核心参数

核心代码在隔离子 shell 中演示单选项三种查询模式与 `-qs` 组合、多选项全真返回码和 `-p` 参数顺序、跨命名空间互查结果、未知选项在 `shopt` 与 `[[ -o` 下的不同 stderr 行为，以及无参 `set +o` 的可重放行格式。所有报错文本都只落临时文件做子串匹配，绝不打印带行号的完整 stderr。

对照输出时注意三行数字：`p_off` 那一行打印的是可重放文本 `shopt -u cmdhist` 但 `p_off_rc` 和 `q_off_rc` 都是 1；跨命名空间那行里 `shopt_in_dash_o` 为 1（查不到即假）而 `shopt_q` 为 0（明明开着），反过来 `pipe_in_shopt_q` 为 1 且 `pipe_q_err` 为 yes（报错到 stderr）。最后一行 `stderr_empty_all=yes` 确认两个子测试块自身 stderr 文件为空。

```bash
tmp=$(mktemp -d) || exit 1
trap 'rm -rf -- "$tmp" 2>/dev/null' EXIT
tab=$'\t'
(
  shopt -s cmdhist
  out=$(shopt cmdhist); r_def=$?
  p_on=$(shopt -p cmdhist); r_pon=$?
  shopt -q cmdhist; r_qon=$?
  shopt -u cmdhist
  p_off=$(shopt -p cmdhist); r_poff=$?
  shopt -q cmdhist; r_qoff=$?
  printf 'on_def_rc=%s tail=%s p_on=%s p_on_rc=%s q_on_rc=%s\n' "$r_def" "${out##*"$tab"}" "$p_on" "$r_pon" "$r_qon"
  printf 'p_off=%s p_off_rc=%s q_off_rc=%s\n' "$p_off" "$r_poff" "$r_qoff"
  shopt -u lithist
  shopt -qs lithist >"$tmp/qs_o"
  qs_rc=$?
  shopt -q lithist; qs_q=$?
  printf 'qs_rc=%s after_q=%s silent=%s\n' "$qs_rc" "$qs_q" "$([[ ! -s "$tmp/qs_o" ]] && printf yes || printf no)"
  shopt -s cmdhist; shopt -u lithist
  shopt -q cmdhist lithist; multi_rc=$?
  p12=$(shopt -p cmdhist lithist || true)
  p21=$(shopt -p lithist cmdhist || true)
  order_ok=$([[ "$p12" == $'shopt -s cmdhist\nshopt -u lithist' && "$p21" == $'shopt -u lithist\nshopt -s cmdhist' ]] && printf yes || printf no)
  printf 'multi_q_mixed_rc=%s order_ok=%s\n' "$multi_rc" "$order_ok"
) >"$tmp/s1" 2>"$tmp/e1"
cat "$tmp/s1"
(
  shopt -s cmdhist
  [[ -o cmdhist ]]; d_sh=$?
  shopt -q cmdhist; q_sh=$?
  set -o pipefail
  [[ -o pipefail ]]; d_pipe=$?
  shopt -q pipefail >"$tmp/qpo" 2>"$tmp/qpe"; q_pipe=$?
  printf 'shopt_in_dash_o=%s shopt_q=%s pipe_in_dash_o=%s pipe_in_shopt_q=%s pipe_q_err=%s\n' "$d_sh" "$q_sh" "$d_pipe" "$q_pipe" "$([[ -s "$tmp/qpe" ]] && printf yes || printf no)"
) >"$tmp/s2" 2>"$tmp/e2"
cat "$tmp/s2"
shopt -q no_such_shopt_zz999 >"$tmp/uo" 2>"$tmp/ue"; uq=$?
[[ -o no_such_shopt_zz999 ]] >"$tmp/udo" 2>"$tmp/ude"; ud=$?
case "$(<"$tmp/ue")" in *"invalid shell option name"*) um=yes ;; *) um=no ;; esac
printf 'unknown_shopt_q_rc=%s has_msg=%s unknown_dash_o_rc=%s dash_o_err_empty=%s\n' "$uq" "$um" "$ud" "$([[ ! -s "$tmp/ude" ]] && printf yes || printf no)"
set -o pipefail
set +o >"$tmp/splus.txt"
while IFS= read -r l; do
  case "$l" in *pipefail*) printf 'bare_set_plus_o_row=%s\n' "$l" ;; esac
done <"$tmp/splus.txt"
printf 'stderr_empty_all=%s\n' "$([[ ! -s "$tmp/e1" && ! -s "$tmp/e2" ]] && printf yes || printf no)"
```

| 退出码规则与实测边界 | 输出通道与文本形态 | 退出码规则与实测边界 |
|---|---|---|
| `shopt cmdhist` 默认模式 | stdout 输出选项名、空格补齐、一个 Tab 再接 `on` 或 `off` | 开时 rc 为 0，关时 rc 为 1，stderr 空；空格补齐列宽在 Cygwin 与 MSYS 下不同 |
| `shopt -p` 可重放模式 | stdout 输出单行 `shopt -s 名` 或 `shopt -u 名`（单空格无 Tab） | 退出码不恒为 0：跟 `-q` 一样开为 0、关为 1；关闭时文本照常打印 |
| `shopt -q` 静默模式 | 对已知选项 stdout 与 stderr 双双完全为空 | 只凭退出码报告状态：开 0 关 1；但对未知选项仍往 stderr 报错并返回 1 |
| `-pq` 与 `-qs` 组合 | `-pq` 被 `-q` 静默压掉不输出文本；`-qs` 先开启再静默返回 | `-pq` 开 0 关 1；`-qs` 能把原本关闭的选项真正打开，返回 0 且随后 `-q` 也为 0 |
| 多选项 `shopt -q a b` | 不打印任何输出，只给整体退出码 | 逻辑 AND：全部开启才返回 0，任一为关返回 1；不能取反当「至少开一个」用 |
| 多选项 `shopt -p a b` | 每行一条 `shopt -s/-u` 语句，行间为换行符 | 严格按传入参数顺序输出（不排序、不去重），退出码仍随各选项状态决定 |
| `[[ -o 名称 ]]` 条件测试 | stdout 与 stderr 全空（含未知名称也静默） | 只查 `set -o` 命名空间：查 shopt 专属选项恒返回 1；未知选项也静默返回 1 |
| 无参 `set -o` 与 `set +o` | `set -o` 输出对齐表；`set +o` 输出 `set -o ...` 或 `set +o ...` 命令行 | 两者退出码都为 0 且都是只读不改状态；无参 `set +o` 不是关闭全部选项 |

## 编写可移植 Bash 脚本时的开关防御性检查

想象你在维护一个要在 Linux CI、开发者本机 Cygwin 和 Windows Git Bash 上同时运行的构建脚本。脚本开头需要根据开关状态决定是否启用某种严格检查，并在函数执行前后备份和恢复临时改动的 shell 选项。一位同事写了一段看起来很稳的封装：在 `set -e` 脚本顶部写 把 `shopt -p lithist` 的命令替换结果直接赋给变量 `saved` 备份选项，检查 `nullglob` 或 `cmdhist` 时写 `if [[ -o cmdhist ]]; then`，最后用 `set +o` 试图恢复环境。结果脚本在 `lithist` 默认关闭的机器上一进函数就莫名其妙退出，而且没有任何错误输出；明明外面已经打开了的选项，`[[ -o` 分支却死活进不去。

把问题逐个拆开就能看清根因。第一处把 `shopt -p lithist` 的命令替换结果赋给变量 `saved`：当 `lithist` 关闭时，`shopt -p` 往 stdout 打出 `shopt -u lithist` 并以状态 1 退出，而 Shell 里简单的变量赋值语句的退出码就是右侧命令替换的退出码。在 `set -e` 开启时，这条赋值语句不在 `if` 条件等豁免上下文里，就会直接触发 errexit 终止当前 shell。我们在本机实测这个子 shell 返回码为 1、`SHOULD_NOT_PRINT` 标记根本没打印出来、stderr 文件也是 0 字节——用户看到的现象就是「脚本无声无息消失了」。稳妥做法是备份时不靠命令替换裸赋值硬扛 `set -e`：要么在 `if` 条件上下文里用赋值接收 `shopt -p` 输出并显式判断返回码（此时走 `else` 分支且 `$?` 为 1），要么在命令替换内部加逻辑或接 `true` 保护（对 `shopt -p cmdhist` 这样处理后，实测保存的字符串仍是 `shopt -u cmdhist` 且整体返回 0），并在生产脚本里先确认选项名有效。

第二处 `[[ -o cmdhist ]]` 属于跨命名空间误用。Bash 内部 `shopt` 表和 `set -o` 表是两套独立选项集合，`[[ -o 名字 ]]` 只认识后者。我们的矩阵实测无论 `cmdhist` 开着还是关着，`[[ -o cmdhist ]]` 都返回 1，而同一时刻 `shopt -q cmdhist` 正确返回 0 或 1。更隐蔽的是它对未知名字也不报错——把 `pipefail` 或 `noglob` 拿给 `shopt -q` 查至少还会往 stderr 打 `invalid shell option name`（虽然退出码也是 1），而把 `cmdhist`、`lithist` 拿给 `[[ -o` 查连 stderr 都是空的。所以防御性检查的规矩只有一条：`shopt` 选项用 `shopt -q 名字`，`set -o` 选项用 `[[ -o 名字 ]]` 或 `set -o` 查询，绝不交叉混用。

第三处恢复与跨机器运行要选对机制。脚本内临时切换选项后恢复，可以在隔离子 shell 里用可信来源的 `shopt -p` 快照配 `eval` 重放（只 `eval` 你自己刚生成的固定选项命令，绝不 `eval` 外部不可信字符串），或者在子 shell 里执行完自动还原。跨脚本、跨进程传递开启状态时不要依赖未经验证的环境变量，可以直接调用当前 Bash 二进制 `"$BASH"` 并传 `-O 选项名` 开启、`+O 选项名` 关闭（实测 `-O lithist +O cmdhist` 启动的子进程里 `lithist` 查询返回 0、`cmdhist` 返回 1）。另外保存 `$?` 一定要紧接被测命令执行，先执行别的赋值或读取文件会把 `$?` 覆盖成 0。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
#!/usr/bin/env bash

tmp=$(mktemp -d) || exit 1
trap 'rm -rf -- "$tmp" 2>/dev/null' EXIT
tab=$'\t'

fail_check() {
  printf 'failed: %s\n' "$1" >&2
  exit 1
}

c01=1
for spec in 'cmdhist:0:shopt -s cmdhist' 'lithist:1:shopt -u lithist' 'extquote:0:shopt -s extquote' 'globasciiranges:0:shopt -s globasciiranges' 'localvar_unset:1:shopt -u localvar_unset'; do
  name=${spec%%:*}
  rest=${spec#*:}
  want_rc=${rest%%:*}
  want_p=${rest#*:}
  po=$(shopt -p "$name" 2>"$tmp/e1"); prc=$?
  e1=$(<"$tmp/e1")
  shopt -q "$name" >"$tmp/o1" 2>"$tmp/e2"; qrc=$?
  o1=$(<"$tmp/o1"); e2=$(<"$tmp/e2")
  if [[ "$prc" != "$want_rc" || "$qrc" != "$want_rc" || "$po" != "$want_p" || -n "$e1" || -n "$e2" || -n "$o1" ]]; then
    c01=0
  fi
done

run_mode() {
  local st="$1" mode="$2" want_rc="$3" kind="$4" want_tail="$5"
  (
    if [[ "$st" == on ]]; then shopt -s cmdhist; else shopt -u cmdhist; fi
    case "$mode" in
      default) shopt cmdhist ;;
      p) shopt -p cmdhist ;;
      q) shopt -q cmdhist ;;
      pq) shopt -pq cmdhist ;;
    esac
  ) >"$tmp/o2" 2>"$tmp/e3"
  local rc=$?
  local o e
  o=$(<"$tmp/o2"); e=$(<"$tmp/e3")
  [[ "$rc" == "$want_rc" && -z "$e" ]] || return 1
  case "$kind" in
    tab) [[ "$o" == *"$tab"* && "${o##*"$tab"}" == "$want_tail" ]] ;;
    exact) [[ "$o" == "$want_tail" ]] ;;
    empty) [[ -z "$o" ]] ;;
  esac
}

c02=0
run_mode on default 0 tab on && run_mode off default 1 tab off && c02=1

c03=0
if run_mode on p 0 exact 'shopt -s cmdhist' && run_mode off p 1 exact 'shopt -u cmdhist'; then
  saved_rc_test=$(
    shopt -u cmdhist
    saved=$(shopt -p cmdhist)
    printf '%s' "$?"
  )
  saved_or_true=$(
    shopt -u cmdhist
    saved=$(shopt -p cmdhist || true)
    printf '%s|%s' "$?" "$saved"
  )
  if [[ "$saved_rc_test" == "1" && "$saved_or_true" == '0|shopt -u cmdhist' ]]; then
    c03=1
  fi
fi

c04=0
run_mode on q 0 empty '' && run_mode off q 1 empty '' && c04=1

c05=0
run_mode on pq 0 empty '' && run_mode off pq 1 empty '' && c05=1

c06=0
q_after=$(
  shopt -u lithist
  shopt -qs lithist >"$tmp/o6c" 2>"$tmp/e6d"
  rc_first=$?
  shopt -q lithist
  rc_q=$?
  printf '%s,%s' "$rc_first" "$rc_q"
)
if [[ "$q_after" == '0,0' && ! -s "$tmp/o6c" && ! -s "$tmp/e6d" ]]; then
  c06=1
fi

multi_q_rc() {
  local c="$1"
  (
    case "$c" in
      all_on) shopt -s cmdhist lithist ;;
      mixed1) shopt -s cmdhist; shopt -u lithist ;;
      mixed2) shopt -u cmdhist; shopt -s lithist ;;
      all_off) shopt -u cmdhist lithist ;;
    esac
    shopt -q cmdhist lithist
  ) >"$tmp/o7" 2>"$tmp/e7"
  local rc=$?
  [[ ! -s "$tmp/o7" && ! -s "$tmp/e7" ]] || { printf 'bad'; return; }
  printf '%s' "$rc"
}
r_all_on=$(multi_q_rc all_on)
r_mix1=$(multi_q_rc mixed1)
r_mix2=$(multi_q_rc mixed2)
r_all_off=$(multi_q_rc all_off)
c07=0
[[ "$r_all_on" == 0 && "$r_mix1" == 1 && "$r_mix2" == 1 && "$r_all_off" == 1 ]] && c07=1

m1=$( ( shopt -u cmdhist; shopt -s lithist; shopt -p cmdhist lithist ) 2>"$tmp/e8a" )
rcm1=$?
m2=$( ( shopt -u cmdhist; shopt -s lithist; shopt -p lithist cmdhist ) 2>"$tmp/e8b" )
rcm2=$?
exp1=$'shopt -u cmdhist\nshopt -s lithist'
exp2=$'shopt -s lithist\nshopt -u cmdhist'
c08=0
if [[ "$m1" == "$exp1" && "$m2" == "$exp2" && ! -s "$tmp/e8a" && ! -s "$tmp/e8b" ]]; then
  m3=$( ( shopt -u cmdhist; shopt -s lithist; shopt -u extquote; shopt -p extquote cmdhist lithist ) 2>"$tmp/e8c" )
  exp3=$'shopt -u extquote\nshopt -u cmdhist\nshopt -s lithist'
  [[ "$m3" == "$exp3" && ! -s "$tmp/e8c" ]] && c08=1
fi

u_all_ok=1
for um in q p s bare; do
  (
    case "$um" in
      q) shopt -q no_such_shopt_zz999 ;;
      p) shopt -p no_such_shopt_zz999 ;;
      s) shopt -s no_such_shopt_zz999 ;;
      bare) shopt no_such_shopt_zz999 ;;
    esac
  ) >"$tmp/ou" 2>"$tmp/eu"
  urc=$?
  uo=$(<"$tmp/ou"); ue=$(<"$tmp/eu")
  case "$ue" in
    *"shopt: no_such_shopt_zz999: invalid shell option name"*) has_msg=1 ;;
    *) has_msg=0 ;;
  esac
  [[ "$urc" == 1 && -z "$uo" && -n "$ue" && "$has_msg" == 1 ]] || u_all_ok=0
done
(
  [[ -o no_such_shopt_zz999 ]]
) >"$tmp/ou_dash" 2>"$tmp/eu_dash"
udrc=$?
ud_o=$(<"$tmp/ou_dash"); ud_e=$(<"$tmp/eu_dash")
c09=0
[[ "$u_all_ok" == 1 && "$udrc" == 1 && -z "$ud_o" && -z "$ud_e" ]] && c09=1

ns_out=$( (
  shopt -s cmdhist
  [[ -o cmdhist ]]; r1=$?
  shopt -q cmdhist; q1=$?
  shopt -u cmdhist
  [[ -o cmdhist ]]; r2=$?
  shopt -q cmdhist; q2=$?
  set -o pipefail
  [[ -o pipefail ]]; p_on=$?
  shopt -q pipefail >"$tmp/po" 2>"$tmp/pe"; pq_rc=$?
  set +o pipefail
  [[ -o pipefail ]]; p_off=$?
  printf '%s,%s,%s,%s,%s,%s,%s,%s,%s' "$r1" "$q1" "$r2" "$q2" "$p_on" "$pq_rc" "$p_off" "$(wc -c <"$tmp/po")" "$([[ -s "$tmp/pe" ]] && printf 1 || printf 0)"
) 2>"$tmp/e10" )
c10=0
[[ "$ns_out" == '1,0,1,1,0,1,1,0,1' && ! -s "$tmp/e10" ]] && c10=1

for pair in "c01:$c01" "c02:$c02" "c03:$c03" "c04:$c04" "c05:$c05" "c06:$c06" "c07:$c07" "c08:$c08" "c09:$c09" "c10:$c10"; do
  [[ "${pair#*:}" == 1 ]] || fail_check "${pair%%:*}"
done

rm -rf -- "$tmp" 2>/dev/null
[[ ! -d "$tmp" ]] || fail_check cleanup

printf '%s\n' \
  'fixture_init_defaults=true' \
  'default_tab_format=true' \
  'p_mode_rc_follows_state=true' \
  'q_mode_silent_rc=true' \
  'pq_quiet_priority=true' \
  'qs_combo_enables_silently=true' \
  'multi_q_and_logic=true' \
  'multi_p_arg_order=true' \
  'unknown_option_matrix=true' \
  'cross_namespace_matrix=true'
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
fixture_init_defaults=true
default_tab_format=true
p_mode_rc_follows_state=true
q_mode_silent_rc=true
pq_quiet_priority=true
qs_combo_enables_silently=true
multi_q_and_logic=true
multi_p_arg_order=true
unknown_option_matrix=true
cross_namespace_matrix=true
```

![shopt 查询模式与 set -o 命名空间鸿沟实测 终端实测输出截图](/images/bash-shopt-query-modes-set-o-namespace-output.png)

第一项 `fixture_init_defaults=true` 验证了五个夹具选项在非交互 Bash 脚本里的初始默认状态与双模式一致性：`cmdhist`、`extquote`、`globasciiranges` 默认开启，`lithist`、`localvar_unset` 默认关闭；对每个选项 `shopt -p` 输出的精确单行文本分别是 `shopt -s 名字` 或 `shopt -u 名字`，`p` 的返回码、`q` 的返回码都与开 0 关 1 一致，且两者 stderr 全空、`q` 的 stdout 全空。脚本后续每组测试仍显式设定初态，不把默认状态当成理所当然前提。

`default_tab_format=true`、`p_mode_rc_follows_state=true` 和 `q_mode_silent_rc=true` 把单选项三种输出模式的对照讲清楚。默认 `shopt cmdhist` 开时返回 0、关时返回 1，两种情况下 stderr 都为空，stdout 都包含一个 Tab 且最后一个 Tab 之后精确为 `on` 或 `off`——脚本完全没检查 Tab 前有几个空格，这正是跨 Cygwin 与 MSYS 一致的关键。`-p` 模式开时输出精确 `'shopt -s cmdhist'` 返回 0，关时输出精确 `'shopt -u cmdhist'` 返回 1，stderr 同样为空；同一条检查还验证了关闭时直接做 把 `$(shopt -p cmdhist)` 的结果赋给变量 `saved` 简单赋值拿到的返回码是 1，而加逻辑或 `true` 保护后赋值返回码变 0 且字符串内容不变。纯 `-q` 模式则是开 0 关 1 且 stdout、stderr 全空，实现了输出给人看还是给脚本判断的干净分工。

组合标志看 `pq_quiet_priority=true` 和 `qs_combo_enables_silently=true`。同时传 `-p` 和 `-q`（即 `-pq`）时，`-q` 的静默优先级更高：无论选项开着还是关着，stdout 都是空字符串、stderr 也为空，退出码仍按状态为 0 或 1——不要以为加了 `-p` 就能强制把命令文本打出来。而 `-qs lithist` 证明了静默查询与修改动作并不互斥：先 `shopt -u lithist` 确保关闭，再执行 `shopt -qs lithist`，返回码为 0、stdout 与 stderr 全空，紧接着在同一子 shell 内跑 `shopt -q lithist` 返回 0，确认 `lithist` 已被真实开启，一次调用就完成了「开启并确认开启」。

多选项逻辑与顺序由 `multi_q_and_logic=true` 和 `multi_p_arg_order=true` 覆盖。`-q` 传 `cmdhist lithist` 两个选项时，全开组合返回 0，`cmdhist` 开 `lithist` 关的混合组合返回 1，反过来的混合组合也返回 1，全关返回 1，且四种已知选项组合下 stdout 和 stderr 都为空——这就是典型的逻辑与语义：想找「至少一个开启」不能直接用它的取反结果当结论。`-p` 传多个名字时每行输出一条可重放命令且严格跟随参数顺序：先关 `cmdhist` 再开 `lithist` 时，`shopt -p cmdhist lithist` 的结果精确等于中间含一个换行的 `shopt -u cmdhist` 加 `shopt -s lithist` 两行字符串；交换参数顺序调用 `shopt -p lithist cmdhist` 输出的两行顺序也同步对调；三选项测试 `extquote`、`cmdhist`、`lithist` 同样按给定顺序而非字母序输出。

最后两行 `unknown_option_matrix=true` 和 `cross_namespace_matrix=true` 是排障最实用的两组证据。未知选项 `no_such_shopt_zz999` 在 `shopt -q`、`-p`、`-s` 和裸 `shopt` 四种调用下全部返回 1、stdout 为空、stderr 非空且包含精确子串 `shopt: no_such_shopt_zz999: invalid shell option name`（用 `case` 子串匹配所以不受行号变化影响）——说明 `-q` 的静默只对已知选项生效，遇到未知名字照样报错。反观 `[[ -o no_such_shopt_zz999 ]]` 返回 1、stdout 空、stderr 也完全为空。跨表矩阵里 `cmdhist` 开时 `[[ -o cmdhist ]]` 返回 1 而 `shopt -q` 返回 0，关时两者都返回 1；开启 `pipefail` 时 `[[ -o pipefail ]]` 返回 0，但 `shopt -q pipefail` 返回 1、stdout 空、stderr 非空，随后 `set +o pipefail` 关掉后 `[[ -o pipefail ]]` 回到 1。全部数字精确对上，没有任何 stderr 泄漏到脚本外。

## 常见报错与排查对照

这张排查表集中列出 `shopt`、`set` 和 `[[ -o` 混用时最典型的现象与根因。排查顺序建议先看 stderr 是否为空、再确认退出码来自哪条命令（有没有被后续命令替换覆盖），最后核对选项名到底属于 `shopt` 表还是 `set -o` 表。表中的修复写法都可以直接在非交互脚本中复用。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `set -e` 下备份选项脚本静默退出 | `shopt -p` 对关闭选项返回 1，简单赋值继承该返回码触发 errexit | 放进 `if` 条件判断，或在命令替换内部用逻辑或接 `true` 保护返回码 |
| 明明开了 `nullglob` 用 `[[ -o` 却是假 | `[[ -o` 只查 `set -o` 表，对 shopt 专属选项恒返回 1 且不报错 | 改用 `shopt -q nullglob` 判断 shopt 选项开关状态 |
| `shopt -q pipefail` 返回 1 以为没开 | `pipefail` 属于 `set -o` 表，`shopt` 把它当未知选项往 stderr 报错 | 改用 `[[ -o pipefail ]]` 查询，并把 stderr 重定向到临时文件排错 |
| 按固定空格数匹配默认 `shopt` 输出失败 | Cygwin 5.3 与 MSYS 5.2 空格补齐列宽不同（13 空格对 8 空格） | 只断言含 Tab 并用参数展开取最后一个 Tab 后的 `on` 或 `off` |
| `shopt -q` 查错选项名却没有静默 | `-q` 静默只针对已知选项，未知选项名照样往 stderr 写诊断 | 脚本先固定合法选项名，排查时检查捕获到的 stderr 子串而非整行 |
| 以为无参 `set +o` 会清空所有选项 | 无参 `set +o` 是只读打印可重放命令清单，退出码 0 且不修改状态 | 要关闭具体选项写 `set +o pipefail` 并直接执行，不要放进命令替换里执行 |
| 把 `set +o pipefail` 包进 `$()` 没生效 | 命令替换在子 shell 里执行，退出后父 shell 选项完全不变 | 直接在目标 shell 或目标子 shell 语句流里执行 `set +o pipefail` |
| 多选项 `shopt -q a b` 取反当任一开启 | 多参数 `-q` 做的是全真逻辑与，不是任一真逻辑或 | 全真条件直接用 `shopt -q a b`；任一开启需分别查询后用 Shell 逻辑或组合 |

## 跨命名空间隔离与快照重放的作用域细节

进阶脚本深入 `set -e` 上下文豁免、跨子 shell 与命令替换的状态作用域、无参列表的可重放结构、新 Bash 子进程中的快照恢复、重复与未知混合参数以及 `--` 选项结束标记。这些点共同决定了备份恢复代码在高并发或嵌套 Shell 环境里是否真的可靠。

所有子进程都通过 `"$BASH"` 启动当前同款 Bash 可执行文件，避免 PATH 里混入其它版本 Shell 或 Windows WSL 包装器；所有含 `set -e` 的试验都在独立子 shell 里跑，外层脚本不开 `set -e`，子进程的 stderr 一律写进临时文件核对字节数。

```bash
#!/usr/bin/env bash

tmp=$(mktemp -d) || exit 1
trap 'rm -rf -- "$tmp" 2>/dev/null' EXIT
tab=$'\t'

fail_check() {
  printf 'failed: %s\n' "$1" >&2
  exit 1
}

(
  set -e
  shopt -u cmdhist
  saved=$(shopt -p cmdhist)
  printf 'SHOULD_NOT_PRINT'
) >"$tmp/o1a" 2>"$tmp/e1a"
r1a=$?
(
  set -e
  shopt -u cmdhist
  if saved=$(shopt -p cmdhist); then
    printf 'IN_THEN'
  else
    inner_rc=$?
    printf 'IN_ELSE_%s' "$inner_rc"
  fi
) >"$tmp/o1b" 2>"$tmp/e1b"
r1b=$?
(
  set -e
  shopt -u cmdhist
  saved=$(shopt -p cmdhist || true)
  printf 'AFTER_TRUE:%s' "$saved"
) >"$tmp/o1c" 2>"$tmp/e1c"
r1c=$?
c01=0
if [[ "$r1a" == 1 && ! -s "$tmp/o1a" && ! -s "$tmp/e1a" \
   && "$r1b" == 0 && "$(<"$tmp/o1b")" == 'IN_ELSE_1' && ! -s "$tmp/e1b" \
   && "$r1c" == 0 && "$(<"$tmp/o1c")" == 'AFTER_TRUE:shopt -u cmdhist' && ! -s "$tmp/e1c" ]]; then
  c01=1
fi

ns2=$(
  (
    set -o noglob
    [[ -o noglob ]]; n_on=$?
    shopt -q noglob >"$tmp/no1" 2>"$tmp/ne1"; nq=$?
    set +o noglob
    [[ -o noglob ]]; n_off=$?
    shopt -u lithist
    [[ -o lithist ]]; l_off=$?
    shopt -s lithist
    [[ -o lithist ]]; l_on=$?
    shopt -q lithist; lq_on=$?
    printf '%s,%s,%s,%s,%s,%s,%s' "$n_on" "$nq" "$n_off" "$l_off" "$l_on" "$lq_on" "$([[ -s "$tmp/ne1" && ! -s "$tmp/no1" ]] && printf 1 || printf 0)"
  ) 2>"$tmp/e2"
)
c02=0
[[ "$ns2" == '0,1,1,1,1,0,1' && ! -s "$tmp/e2" ]] && c02=1

fmt_rows=$(
  (
    set -o pipefail
    set -o >"$tmp/so_file"
    rc_so=$?
    set +o >"$tmp/splus_file"
    rc_sp=$?
    so_row=''
    while IFS= read -r l; do case "$l" in pipefail*) so_row="$l" ;; esac; done <"$tmp/so_file"
    splus_row=''
    while IFS= read -r l; do case "$l" in *pipefail*) splus_row="$l" ;; esac; done <"$tmp/splus_file"
    printf '%s,%s,%s,%s' "$rc_so" "$rc_sp" "${so_row##*"$tab"}" "$splus_row"
  ) 2>"$tmp/e3"
)
c03=0
[[ "$fmt_rows" == '0,0,on,set -o pipefail' && "$fmt_rows" != *"$tab"* ]] && c03=1

mut_res=$(
  (
    set -o pipefail
    set +o >"$tmp/bare_plus_o.txt" 2>"$tmp/bare_plus_o.err"
    rc_bare=$?
    [[ -o pipefail ]]; still_on=$?
    set +o pipefail >"$tmp/arg_plus_o.txt" 2>"$tmp/arg_plus_o.err"
    rc_arg=$?
    [[ -o pipefail ]]; after_arg=$?
    set -o pipefail
    dummy=$(set +o pipefail)
    [[ -o pipefail ]]; after_cmdsubst=$?
    row_file=$(while IFS= read -r l; do case "$l" in *pipefail*) printf '%s' "$l" ;; esac; done <"$tmp/bare_plus_o.txt")
    printf '%s,%s,%s,%s,%s,%s,%s' "$rc_bare" "$still_on" "$rc_arg" "$after_arg" "$after_cmdsubst" "$([[ ! -s "$tmp/arg_plus_o.txt" ]] && printf 1 || printf 0)" "$row_file"
  ) 2>"$tmp/e4"
)
c04=0
[[ "$mut_res" == '0,0,0,1,0,1,set -o pipefail' && ! -s "$tmp/e4" && ! -s "$tmp/bare_plus_o.err" ]] && c04=1

bare_p_res=$(
  (
    shopt -s cmdhist
    shopt -u lithist
    shopt -p >"$tmp/bare_p.txt" 2>"$tmp/bare_p.err"
    bp_rc=$?
    has_c=0; has_l=0; bad_prefix=0
    while IFS= read -r l; do
      case "$l" in
        'shopt -s cmdhist') has_c=1 ;;
        'shopt -u lithist') has_l=1 ;;
      esac
      case "$l" in
        'shopt -s '*|'shopt -u '*) ;;
        *) bad_prefix=1 ;;
      esac
    done <"$tmp/bare_p.txt"
    printf '%s,%s,%s,%s,%s' "$bp_rc" "$has_c" "$has_l" "$bad_prefix" "$([[ ! -s "$tmp/bare_p.err" ]] && printf 1 || printf 0)"
  ) 2>"$tmp/e5"
)
c05=0
[[ "$bare_p_res" == '0,1,1,0,1' && ! -s "$tmp/e5" ]] && c05=1

(
  shopt -s cmdhist; shopt -u lithist; shopt -s extquote
  shopt -p cmdhist lithist extquote >"$tmp/snap.txt" 2>"$tmp/snap_gen.err"
)
rc_snap_gen=$?
cat >"$tmp/rchild.sh" <<'EOF'
shopt -u cmdhist
shopt -s lithist
shopt -u extquote
saved=$(<"$1")
eval "$saved" || exit 2
shopt -q cmdhist; r1=$?
shopt -q lithist; r2=$?
shopt -q extquote; r3=$?
after=$(shopt -p cmdhist lithist extquote 2>/dev/null || true)
if [[ "$r1" == 0 && "$r2" == 1 && "$r3" == 0 && "$after" == "$saved" ]]; then
  printf 'fresh_child_replay_ok\n'
else
  exit 3
fi
EOF
"$BASH" "$tmp/rchild.sh" "$tmp/snap.txt" >"$tmp/o6" 2>"$tmp/e6"
rc_child=$?
exp_snap=$'shopt -s cmdhist\nshopt -u lithist\nshopt -s extquote'
snap_read=$(<"$tmp/snap.txt")
c06=0
if [[ "$rc_snap_gen" == 1 && "$snap_read" == "$exp_snap" && "$rc_child" == 0 \
   && "$(<"$tmp/o6")" == 'fresh_child_replay_ok' && ! -s "$tmp/e6" && ! -s "$tmp/snap_gen.err" ]]; then
  c06=1
fi

set_snap_res=$( (
  set -o pipefail
  set -o noglob
  ssnap=$(set +o)
  rc_save=$?
  set +o pipefail
  set +o noglob
  [[ -o pipefail ]] && exit 11
  eval "$ssnap"
  rc_eval=$?
  [[ -o pipefail ]] || exit 12
  [[ -o noglob ]] || exit 13
  row=$(set +o | while IFS= read -r l; do case "$l" in *pipefail*) printf '%s' "$l" ;; esac; done)
  [[ "$row" == 'set -o pipefail' ]] || exit 14
  printf 'SET_REPLAY_OK,%s,%s' "$rc_save" "$rc_eval"
) 2>"$tmp/e7" )
c07=0
[[ "$set_snap_res" == 'SET_REPLAY_OK,0,0' && ! -s "$tmp/e7" ]] && c07=1

mix_res=$(
  (
    shopt -s cmdhist
    shopt -q cmdhist no_such_shopt_zz999 >"$tmp/mo1" 2>"$tmp/me1"; m1rc=$?
    shopt -q cmdhist cmdhist >"$tmp/mo2" 2>"$tmp/me2"; d_on_rc=$?
    shopt -u cmdhist
    shopt -q cmdhist cmdhist >"$tmp/mo3" 2>"$tmp/me3"; d_off_rc=$?
    shopt -s cmdhist
    p_dup_on=$(shopt -p cmdhist cmdhist 2>"$tmp/me4"); pd_on_rc=$?
    shopt -u cmdhist
    p_dup_off=$(shopt -p cmdhist cmdhist 2>"$tmp/me5"); pd_off_rc=$?
    case "$(<"$tmp/me1")" in *"invalid shell option name"*) has_u=1 ;; *) has_u=0 ;; esac
    exp_pd_on=$'shopt -s cmdhist\nshopt -s cmdhist'
    exp_pd_off=$'shopt -u cmdhist\nshopt -u cmdhist'
    dup_ok=0
    [[ "$p_dup_on" == "$exp_pd_on" && "$p_dup_off" == "$exp_pd_off" && ! -s "$tmp/me4" && ! -s "$tmp/me5" ]] && dup_ok=1
    printf '%s,%s,%s,%s,%s,%s,%s' "$m1rc" "$has_u" "$d_on_rc" "$d_off_rc" "$pd_on_rc" "$pd_off_rc" "$dup_ok"
  ) 2>"$tmp/e8m"
)
c08=0
if [[ "$mix_res" == '1,1,0,1,0,1,1' && ! -s "$tmp/e8m" && ! -s "$tmp/mo1" && ! -s "$tmp/mo2" && ! -s "$tmp/mo3" ]]; then
  c08=1
fi

dd_res=$(
  (
    shopt -s cmdhist
    shopt -q -- cmdhist >"$tmp/ddo1" 2>"$tmp/dde1"; q1=$?
    shopt -- cmdhist >"$tmp/ddo2" 2>"$tmp/dde2"; b1=$?
    shopt -u cmdhist
    shopt -q -- cmdhist >"$tmp/ddo3" 2>"$tmp/dde3"; q0=$?
    shopt -- cmdhist >"$tmp/ddo4" 2>"$tmp/dde4"; b0=$?
    o2=$(<"$tmp/ddo2"); o4=$(<"$tmp/ddo4")
    t2=${o2##*"$tab"}; t4=${o4##*"$tab"}
    ok_tab=0
    [[ "$o2" == *"$tab"* && "$t2" == 'on' && "$o4" == *"$tab"* && "$t4" == 'off' ]] && ok_tab=1
    empty_all=0
    [[ ! -s "$tmp/ddo1" && ! -s "$tmp/dde1" && ! -s "$tmp/ddo3" && ! -s "$tmp/dde3" ]] && empty_all=1
    printf '%s,%s,%s,%s,%s,%s' "$q1" "$b1" "$q0" "$b0" "$ok_tab" "$empty_all"
  ) 2>"$tmp/e9m"
)
c09=0
[[ "$dd_res" == '0,0,1,1,1,1' && ! -s "$tmp/e9m" && ! -s "$tmp/dde2" && ! -s "$tmp/dde4" ]] && c09=1

cat >"$tmp/cli_child.sh" <<'EOF'
shopt -q lithist; q1=$?
shopt -q cmdhist; q2=$?
printf '%s,%s\n' "$q1" "$q2"
EOF
cli_out=$("$BASH" -O lithist +O cmdhist "$tmp/cli_child.sh" 2>"$tmp/cli_err")
cli_rc=$?
cli_out2=$("$BASH" +O lithist -O cmdhist "$tmp/cli_child.sh" 2>"$tmp/cli_err2")
cli_rc2=$?
c10=0
if [[ "$cli_rc" == 0 && "$cli_out" == '0,1' && ! -s "$tmp/cli_err" \
   && "$cli_rc2" == 0 && "$cli_out2" == '1,0' && ! -s "$tmp/cli_err2" ]]; then
  c10=1
fi

for pair in "c01:$c01" "c02:$c02" "c03:$c03" "c04:$c04" "c05:$c05" "c06:$c06" "c07:$c07" "c08:$c08" "c09:$c09" "c10:$c10"; do
  [[ "${pair#*:}" == 1 ]] || fail_check "${pair%%:*}"
done

rm -rf -- "$tmp" 2>/dev/null
[[ ! -d "$tmp" ]] || fail_check cleanup

printf '%s\n' \
  'errexit_capture_subshell_rule=true' \
  'noglob_lithist_namespace=true' \
  'set_listing_pipefail_rows=true' \
  'set_plus_o_mutation_scopes=true' \
  'bare_shopt_p_listing_shape=true' \
  'fresh_child_snapshot_replay=true' \
  'set_plus_o_snapshot_roundtrip=true' \
  'mixed_and_duplicate_option_args=true' \
  'double_dash_option_end=true' \
  'child_cli_dash_o_plus_o=true'
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
errexit_capture_subshell_rule=true
noglob_lithist_namespace=true
set_listing_pipefail_rows=true
set_plus_o_mutation_scopes=true
bare_shopt_p_listing_shape=true
fresh_child_snapshot_replay=true
set_plus_o_snapshot_roundtrip=true
mixed_and_duplicate_option_args=true
double_dash_option_end=true
child_cli_dash_o_plus_o=true
```

`errexit_capture_subshell_rule=true` 在三种子 shell 场景下给出决定性对照。第一种在 `set -e` 子 shell 里先 `shopt -u cmdhist` 再裸执行 把 `$(shopt -p cmdhist)` 的结果赋给变量 `saved`，后面跟打印标记语句：子 shell 返回码精确为 1，stdout 为空（标记完全没执行到），stderr 文件也是空的——再次实证静默中止。第二种把同样的赋值放进 `if saved=$(shopt -p cmdhist); then ... else ... fi`：进入 `else` 分支，分支内 `$?` 为 1 输出 `IN_ELSE_1`，子 shell 整体退出码变成 0 且 stderr 为空，因为条件表达式的失败按设计不会触发 errexit。第三种用 把 `shopt -p cmdhist` 命令替换在内部用逻辑或接上 `true` 后赋给 `saved`：子 shell 继续执行到末尾并打印 `AFTER_TRUE:shopt -u cmdhist`，退出码 0、stderr 空，证明逻辑或保护既保住了脚本存活又没弄丢可重放命令文本。

第二组跨命名空间补充看 `noglob_lithist_namespace=true`：开启 `noglob` 后 `[[ -o noglob ]]` 返回 0，而 `shopt -q noglob` 返回 1 且 stderr 非空、stdout 为空，关掉 `noglob` 后 `[[ -o noglob ]]` 返回 1；`lithist` 关闭和开启时 `[[ -o lithist ]]` 两次都返回 1，只有 `shopt -q lithist` 在开启后返回 0。子测试 stderr 捕获文件同样为空。这和 basic 里的 `cmdhist`、`pipefail` 矩阵相互印证，说明命名空间隔离不是某个选项的特例，而是两套机制的结构属性。

无参列表与修改作用域看 `set_listing_pipefail_rows=true` 和 `set_plus_o_mutation_scopes=true`。前者在 `pipefail` 开启的子 shell 里验证裸 `set -o` 返回 0、裸 `set +o` 也返回 0；`pipefail` 行在 `set -o` 里按 Tab 切尾字段是 `on`，在 `set +o` 里精确等于 `'set -o pipefail'` 且不含 Tab。后者四连验证：在 `set -o pipefail` 后直接跑带参数的 `set +o`（输出重定向到文件）返回 0 且 `pipefail` 仍为开（查询返回码 0），文件里那行仍是 `'set -o pipefail'`；紧接着直接执行 `set +o pipefail` 返回 0、stdout 与 stderr 全空，之后 `[[ -o pipefail ]]` 返回 1（已被关闭）；重新开启后再用 把 `$(set +o pipefail)` 的结果赋给变量 `dummy` 命令替换执行，外层 `pipefail` 依然保持开启（查询返回码 0）——证明命令替换只在子 shell 生效。

`bare_shopt_p_listing_shape=true` 和 `fresh_child_snapshot_replay=true` 处理快照结构。裸 `shopt -p` 返回码为 0、stderr 为空，输出里包含我们显式设好的 `shopt -s cmdhist` 和 `shopt -u lithist` 两行，且每一行都匹配 `shopt -s ` 或 `shopt -u ` 前缀；脚本特意不断言总行数，因为实测 Cygwin 5.3.20 是 60 行、Git Bash 5.2.26 是 58 行，内建选项总数随构建不同。跨进程重放测试里，先在子 shell 把三项设为开、关、开并写出快照文件（这次生成 `shopt -p` 的返回码实测为 1，因为快照含关闭项 `lithist`，但文件内容精确等于三行预期命令），再用 `"$BASH"` 启动全新子脚本从全反状态读文件 `eval` 重放：三个 `shopt -q` 返回码恢复为 0、1、0（再次提醒 0 代表开！），重放后再取的 `shopt -p` 文本与保存快照逐字相等，子脚本打印固定标记且 stderr 为空。

其余四组覆盖更细的边界。`set_plus_o_snapshot_roundtrip=true` 用无参 `set +o` 快照恢复 `pipefail` 和 `noglob`：开启保存（返回 0）后全部关闭，确认 `pipefail` 已关，`eval` 快照返回 0 后两项都恢复开启且 `set +o` 对应行仍为 `'set -o pipefail'`。`mixed_and_duplicate_option_args=true` 验证 `shopt -q cmdhist no_such_shopt_zz999` 在 `cmdhist` 开启时也返回 1、stdout 空且 stderr 含 invalid 消息；重复传两次同一选项名给 `-q` 时返回码照常跟随开关且输出为空，传给 `-p` 时输出精确的重复两行（开启时两行 `shopt -s cmdhist` 返回 0，关闭时两行 `shopt -u cmdhist` 返回 1），证实按参数列表逐个处理、不去重。`double_dash_option_end=true` 确认 `shopt -q -- cmdhist` 与 `shopt -- cmdhist` 中的 `--` 作为选项结束标记正常工作：`-q --` 静默且返回码 0/1 随开关，`shopt --` 输出带 Tab 且尾字段为 `on`/`off`，返回码同样 0/1 且 stderr 为空。最后 `child_cli_dash_o_plus_o=true` 用 `"$BASH" -O lithist +O cmdhist` 与反向 `"$BASH" +O lithist -O cmdhist` 启动两个子脚本，子脚本里 `shopt -q` 分别给出 `0,1` 与 `1,0`，子进程退出码都为 0 且 stderr 全空，证明启动命令行开关可精确预设 shopt 状态。

## 注意事项与适用边界

- `shopt -p` 打印成功不代表返回 0：选项关闭时照样打印 `shopt -u` 行但返回 1，`set -e` 下用简单赋值捕获会直接静默终止脚本，务必放条件上下文或做返回码保护。
- `[[ -o` 只识别 `set -o` 选项且对未知名字静默返回 1；`shopt -q` 查 `set -o` 选项则报错到 stderr。两套命名空间必须分别配对查询，不要交叉使用。
- 默认 `shopt` 与 `set -o` 列表的空格补齐宽度随平台构建不同，裸 `shopt -p` 总行数在 Cygwin 与 MSYS 间也不同；断言按 Tab 取尾字段或检查固定选项行，不要写死列宽或总行数。
- 带参数的 `set +o 选项名` 要直接执行才能修改当前 shell；包在 `$()` 里只改子 shell。`eval` 快照只可用于自己刚生成的可信命令文本，不可 `eval` 外部输入。

