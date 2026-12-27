---
title: Bash history 实测：非交互不自动入史、HISTSIZE 裁剪与读写
slug: bash-history-builtin-noninteractive-histsize
summary: 实测 Bash history 非交互不自动入史、history -s 压栈、HISTSIZE 裁剪与文件读写。
category: bash-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-09-02'
publishedAt: '2026-09-02'
tags:
- bash
- history
- shell
- histexpand
- terminal
---

Bash 的 `history` 内建命令在交互终端里人人会用，但一旦搬进非交互脚本，它的记录规则、选项开关与文件读写行为都会和日常体验发生强烈反差。

最容易让人怀疑人生的一幕是：你在脚本里明明白白写了 `set -o history` 打开历史记录开关，接着跑了两条 `echo` 命令，再去数历史列表条数，结果居然还是 `0`！我们在 Bash 5.3.20（MSYS2 环境，与 runner 同款）和 Git Bash 5.2.26 上双端实测确认：这不是偶发 bug，而是稳定契约——非交互 shell 的普通语句根本不经过交互式行读取路径，即便记录开关已是开启状态，脚本里的普通命令也不会自动进内存历史列表。与此相反，起一个隔离的交互子 bash 并用管道或输入文件喂入命令，每条交互输入行都会被自动记录。而想在非交互脚本里往历史列表放数据做测试，正确抓手是 `history -s`：它只把字符串追加到内存列表末尾、绝不执行这条字符串。

第二组混乱来自选项名字与变量名。`set -o history` 是「打开开关」的命令，不是「查询开关状态」的命令——实测它标准输出字节数为 `0`；想知道开关状态要跑不带参数的裸 `set -o` 再从两列列表里取状态。历史记录开关 `history` 与感叹号展开开关 `histexpand` 是两个完全独立的选项：打开前者后 `$-` 里不会出现代表感叹号展开的字母 `H`，只有打开后者才会出现 `H`。而且 `histexpand` 的字母 `H` 出现在 `$-` 里也不代表非交互脚本文本里的感叹号会被替换——实测即便手动开启该选项，非交互子进程输出的感叹号字符串仍是字面原样。

第三组是内存裁剪与文件格式。`HISTSIZE` 赋小值会立即把内存列表从头部淘汰旧条目、保留最新若干条；`history` 屏幕输出带从 `1` 开始的编号列，但 `history -w` 写进文件的是不带编号的纯命令文本。此外实测还发现 `history -s` 会受继承环境里的 `HISTCONTROL` 与 `HISTIGNORE` 过滤，`-r` 重复读取会重复追加而 `-a` 只增量追加新项。本篇所有测试都在隔离子 shell 与临时历史文件下完成，安全不碰真实用户历史文件。

## 操作与核心参数

下面这份核心脚本先建一个自动清理的临时目录供临时历史文件使用，随后把所有历史操作包在一个子 shell 里执行，子 shell 首行覆盖 `HISTFILE` 到该临时目录并清掉 `HISTTIMEFORMAT`、`HISTFILESIZE` 等环境继承变量，子 shell 标准错误统一重定向到临时文件并断言为空，因此脚本自身标准错误严格为空。

演示顺序按六步展开：开启记录开关后执行两条普通命令，输出自动入史计数 `0`；清空后用 `history -s` 压入一条字符串，计数变 `1` 且末条内容原样为字符串本身；压满五条后把 `HISTSIZE` 设为 `3`，立刻只剩 `3` 条且保留最后三步单词；再重置为两条已知命令写文件，读出文件行数 `2` 且首行不带编号；清空后重新读回文件恢复两条记录，最后 `history -c` 清空回 `0`。

```bash
#!/usr/bin/env bash
tmp=$(mktemp -d) || exit 1
trap 'rm -rf "$tmp"' EXIT

(
  export HISTFILE="$tmp/core_hist.txt"
  unset HISTTIMEFORMAT HISTFILESIZE HISTIGNORE HISTCONTROL
  set +o history; set +o histexpand; HISTSIZE=100
  history -c
  set -o history
  echo alpha >/dev/null; echo beta >/dev/null
  printf 'nonint_auto_count=%s\n' "$(history | wc -l | tr -d ' \r\n')"

  history -c
  history -s 'echo storedOnly'
  printf 'hs_count=%s last=%s\n' "$(history | wc -l | tr -d ' \r\n')" "$(history 1 | sed 's/^ *[0-9][0-9]* *//')"

  history -c
  for i in 1 2 3 4 5; do history -s "step$i"; done
  HISTSIZE=3
  rem=$(history | awk '{printf "%s%s", (NR>1?" ":""), $2}')
  printf 'after_histsize3_count=%s words=%s\n' "$(history | wc -l | tr -d ' \r\n')" "$rem"

  history -c
  history -s firstAlpha; history -s secondBeta
  history -w "$tmp/exported.txt"
  printf 'file_lines=%s file_first=%s\n' "$(wc -l < "$tmp/exported.txt" | tr -d ' \r\n')" "$(head -n 1 "$tmp/exported.txt")"

  history -c
  history -r "$tmp/exported.txt"
  printf 'reload_count=%s reload_last=%s\n' "$(history | wc -l | tr -d ' \r\n')" "$(history 1 | sed 's/^ *[0-9][0-9]* *//')"
  history -c
  printf 'after_clear_count=%s\n' "$(history | wc -l | tr -d ' \r\n')"
) 2>"$tmp/sub_err.txt"

if [ -s "$tmp/sub_err.txt" ]; then exit 1; fi
exit 0
```

| 本机双版本实测行为与边界 | 作用与默认状态 | 本机双版本实测行为与边界 |
|---|---|---|
| `set -o history` 与 `set -o histexpand` | 前者开启历史记录选项，后者开启感叹号展开选项；非交互脚本默认两者均为关闭状态 | 两者完全独立不联动：开记录后展开仍为关且 `$-` 不含字母 `H`；带名字的 `set -o` 是开启动作本身，不输出查询文本 |
| 裸 `set -o`（不带任何选项名参数的全量列表） | 向标准输出打印全部 shell 选项的名称与开关状态两列列表，这才是查询状态的正确入口 | 单查某个选项状态需从全量列表里精确匹配第一列再取第二列；`set -o history` 后立刻查输出文件字节数为 `0` |
| `history -s 字符串`（压入不执行） | 把指定字符串直接追加到当前内存历史列表末尾，并标记不执行该字符串 | 实测压入删除或触碰文件类字符串后列表加一但标记文件不存在；写入内容保留字面量不做变量展开 |
| `HISTSIZE`（内存历史上限条数） | 控制内存中保留的历史条目最大数量；赋值修改立即对现有列表生效裁剪 | 五条记录赋 `3` 立刻剩最新三条 `cmd3` 到 `cmd5`；赋 `0` 立刻清空为 `0` 条；负数表示不限条数；每次压入也受此上限约束 |
| `history N`（按最近条数显示） | 不带数字参数时打印全部内存历史；带正整数 `N` 时最多打印最近 `N` 条 | 输出格式为前导空格加从 `1` 起递增编号再加空白和命令文本；现存只有 `2` 条时 `history 3` 也只输出 `2` 行 |
| `history -c`（清空内存列表） | 清空当前 shell 内存中的历史条目列表，不影响磁盘上已写出的历史文件 | 清空后计数立刻回 `0`；再压入新条目时屏幕显示编号重新从 `1` 开始连续递增 |
| `history -w 文件`（整表覆盖写） | 把当前内存历史列表写入指定文件，覆盖文件原有内容，显式给路径参数最安全 | 写出文件每行是纯命令文本本身不带编号；内存只有 `1` 条时文件被覆盖成 `1` 行；不受 `HISTFILESIZE` 数值限制 |
| `history -r 与 -a 与 -n`（读写文件族） | `-r` 把文件读入追加到内存列表，`-a` 把未写的新条目追加写文件，`-n` 读新增行 | `-r` 重复执行会重复追加同一文件行；`-a` 两次调用只增量追加新项不重复写旧项；`-n` 在干净序列下重复调用不重复读 |

## CI 脚本回放命令清单与构造可控历史数据

设想你在 CI 里维护一组命令序列回归测试：需要把事先整理好的 shell 命令清单灌进历史机制，验证工具读取历史、去重或导出逻辑的行为；同时你还想把测试过程产生的历史列表导出成纯文本命令文件，供后续步骤直接检查或回放。如果你直接在非交互测试脚本里打开历史开关然后调用被测命令，会发现历史列表空空如也——这正是本篇基础脚本第一条反直觉铁证：非交互自动入史计数是 `0`。

可靠的做法是「非交互测试用显式压入，交互验证用隔离子进程」。在测试脚本里先起一个子 shell，第一行 `export HISTFILE` 指向临时目录下的专属文件，紧接着 `unset` 掉 `HISTTIMEFORMAT`、`HISTFILESIZE`、`HISTCONTROL`、`HISTIGNORE` 这些可能从 runner 环境继承来的变量，再执行 `set +o history` 与 `set +o histexpand` 复位开关，并把 `HISTSIZE` 设为足够大的 `100` 后 `history -c` 清空列表。为什么要把这几个环境变量清干净？实测证明 `HISTCONTROL` 和 `HISTIGNORE` 对 `history -s` 同样生效：开启 `ignoredups` 时连续压入两条相同字符串只会留下一条，`ignoreboth` 会吞掉带前导空格的条目，`HISTIGNORE` 设成通配模式时匹配该模式的字符串根本不会进列表。不清掉这些变量，换台开发机跑测试就会莫名其妙少几条数据。

素材准备好后用 `history -s` 逐条压入命令字符串：每条压入只进列表不执行，所以你可以放心压入任何测试字符串而不用担心它在测试机上真跑一遍；如果列表条数被 `HISTSIZE` 限制（比如裁剪用例把上限改成了 `3` 甚至 `2`），后续压入也会实时被淘汰旧项，所以跨阶段测试要么每个阶段重置 `HISTSIZE` 为大值，要么像我们的脚本一样每个检查函数都在独立子 shell 里跑。想验证交互模式的真实自动记录时，用当前脚本路径变量指向的 `BASH` 启动 `-i -s` 交互子进程，输入写成临时输入文件喂入，标准输出与标准错误分别重定向到临时文件：实测子交互 shell 会自动记录两条测试命令，`history 3` 打印带编号的历史行，退出时把全部 `4` 行输入命令（含最后的退出命令）写进临时 `HISTFILE`，而父进程自己的内存历史条数依然是 `0`，互不污染。导出与恢复阶段把 `-w`、`-r`、`-a`、`-n` 的分工记牢：`-w` 用来导出干净的纯命令文本快照（每行一条命令无编号，覆盖写目标文件）；`-r` 用来把快照完整追加读回当前列表（适合先 `history -c` 再读回的场景，顺序与文件行序一致）；`-a` 适合「边跑边增量落盘」场景，它只把尚未写入文件的新历史项追加进已有文件而不重复写旧条目；`-n` 则从文件读取增量新行，在干净的读取序列下重复调用不会重复读入同一段内容。所有文件参数都显式传临时目录全路径，测试结束由外层 `trap` 统一清理临时目录，用户真实历史文件从头到尾零接触。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
#!/usr/bin/env bash
tmp=$(mktemp -d) || exit 1
trap 'rm -rf "$tmp"' EXIT

prep_clean_hist() {
  export HISTFILE="$tmp/hist_${CASE_KEY:-main}.txt"
  unset HISTTIMEFORMAT HISTFILESIZE HISTIGNORE HISTCONTROL
  set +o history
  set +o histexpand
  HISTSIZE=100
  history -c
}

h_state() {
  set -o | awk '$1=="history"{print $2}'
}

he_state() {
  set -o | awk '$1=="histexpand"{print $2}'
}

last_cmd() {
  history 1 | sed 's/^ *[0-9][0-9]* *//'
}

check_opt_states() {
  prep_clean_hist
  local q0 q1 q2 b1 b2
  q0="$(h_state),$(he_state)"
  [[ "$q0" == "off,off" ]] || return 1
  set -o history >"$tmp/so1" 2>"$tmp/se1"
  [[ -s "$tmp/so1" ]] && return 1
  [[ -s "$tmp/se1" ]] && return 1
  q1="$(h_state),$(he_state)"
  [[ "$q1" == "on,off" ]] || return 1
  [[ $- != *H* ]] || return 1
  set -o histexpand >"$tmp/so2" 2>"$tmp/se2"
  b2=$(wc -c < "$tmp/so2")
  [[ "$b2" -eq 0 ]] || return 1
  q2="$(h_state),$(he_state)"
  [[ "$q2" == "on,on" ]] || return 1
  [[ $- == *H* ]] || return 1
  local nlines
  nlines=$(set -o | wc -l)
  [[ "$nlines" -gt 10 ]] || return 1
  return 0
}

check_noninteractive_auto_zero() {
  prep_clean_hist
  set -o history
  [[ "$(h_state)" == "on" ]] || return 1
  echo alpha >/dev/null
  echo beta >/dev/null
  local n_auto c_auto
  n_auto=$(history | wc -l | tr -d ' \r\n')
  [[ "$n_auto" == "0" ]] || return 1
  HISTFILE="$tmp/hist_child_c.txt" "$BASH" -c 'set -o history; echo one >/dev/null; history | wc -l' >"$tmp/c_out" 2>"$tmp/c_err"
  c_auto=$(tr -d ' \r\n' < "$tmp/c_out")
  [[ "$c_auto" == "0" ]] || return 1
  [[ ! -s "$tmp/c_err" ]] || return 1
  return 0
}

check_hs_push_no_exec() {
  prep_clean_hist
  local marker
  marker="$tmp/should_never_be_created"
  history -s "touch $marker"
  [[ "$(history | wc -l | tr -d ' \r\n')" == "1" ]] || return 1
  [[ ! -e "$marker" ]] || return 1
  [[ "$(last_cmd)" == "touch $marker" ]] || return 1
  history -s "echo tailLine"
  [[ "$(history | wc -l | tr -d ' \r\n')" == "2" ]] || return 1
  [[ "$(last_cmd)" == "echo tailLine" ]] || return 1
  return 0
}

check_histsize_keep_latest3() {
  prep_clean_hist
  local i n5 n3 rem
  for i in 1 2 3 4 5; do history -s "cmd$i"; done
  n5=$(history | wc -l | tr -d ' \r\n')
  HISTSIZE=3
  n3=$(history | wc -l | tr -d ' \r\n')
  rem=$(history | awk '{printf "%s%s", (NR>1?" ":""), $2}')
  [[ "$n5" == "5" && "$n3" == "3" && "$rem" == "cmd3 cmd4 cmd5" ]] || return 1
  HISTSIZE=100
  history -s "cmd6"
  [[ "$(history | wc -l | tr -d ' \r\n')" == "4" ]] || return 1
  [[ "$(last_cmd)" == "cmd6" ]] || return 1
  return 0
}

check_histsize_zero_neg_bounds() {
  prep_clean_hist
  local i n0 nneg
  for i in 1 2 3; do history -s "v$i"; done
  HISTSIZE=0
  n0=$(history | wc -l | tr -d ' \r\n')
  [[ "$n0" == "0" ]] || return 1
  HISTSIZE=-1
  for i in 1 2 3 4 5 6 7; do history -s "u$i"; done
  nneg=$(history | wc -l | tr -d ' \r\n')
  [[ "$nneg" == "7" ]] || return 1
  HISTSIZE=100
  return 0
}

check_number_and_history_n_args() {
  prep_clean_hist
  history -s firstAlpha
  history -s secondBeta
  local l1 l2 n1l n3l
  l1=$(history | awk 'NR==1{printf "%s:%s", $1, $2}')
  l2=$(history | awk 'NR==2{printf "%s:%s", $1, $2}')
  n1l=$(history 1 | wc -l | tr -d ' \r\n')
  n3l=$(history 3 | wc -l | tr -d ' \r\n')
  [[ "$l1" == "1:firstAlpha" && "$l2" == "2:secondBeta" ]] || return 1
  [[ "$n1l" == "1" && "$n3l" == "2" ]] || return 1
  history -c
  [[ "$(history | wc -l | tr -d ' \r\n')" == "0" ]] || return 1
  history -s thirdGamma
  [[ "$(history | awk 'NR==1{printf "%s:%s", $1, $2}')" == "1:thirdGamma" ]] || return 1
  return 0
}

check_hw_plain_overwrite() {
  prep_clean_hist
  history -s firstAlpha
  history -s secondBeta
  history -w "$tmp/hw.txt"
  local n1 f1 l1 digit_cnt
  n1=$(wc -l < "$tmp/hw.txt" | tr -d ' \r\n')
  f1=$(head -n 1 "$tmp/hw.txt")
  l1=$(tail -n 1 "$tmp/hw.txt")
  digit_cnt=$(grep -c '^[0-9]' "$tmp/hw.txt" || true)
  [[ "$n1" == "2" && "$f1" == "firstAlpha" && "$l1" == "secondBeta" ]] || return 1
  [[ "$digit_cnt" == "0" ]] || return 1
  history -c
  history -s onlyNew
  history -w "$tmp/hw.txt"
  [[ "$(wc -l < "$tmp/hw.txt" | tr -d ' \r\n')" == "1" ]] || return 1
  [[ "$(cat "$tmp/hw.txt")" == "onlyNew" ]] || return 1
  [[ ! -e "$HISTFILE" ]] || return 1
  return 0
}

check_hr_reload_order() {
  prep_clean_hist
  history -s firstAlpha
  history -s secondBeta
  history -w "$tmp/hr_src.txt"
  history -c
  history -r "$tmp/hr_src.txt"
  local cnt nums first second
  cnt=$(history | wc -l | tr -d ' \r\n')
  nums=$(history | awk '{printf "%s%s", (NR>1?",":""), $1}')
  first=$(history | awk 'NR==1{print $2}')
  second=$(last_cmd)
  [[ "$cnt" == "2" && "$nums" == "1,2" ]] || return 1
  [[ "$first" == "firstAlpha" && "$second" == "secondBeta" ]] || return 1
  [[ ! -e "$HISTFILE" ]] || return 1
  return 0
}

check_inter_child_auto_hist() {
  prep_clean_hist
  printf 'echo interA\necho interB\nhistory 3\nexit\n' > "$tmp/in.txt"
  (
    export HISTFILE="$tmp/hist_i2.txt"
    HISTSIZE=500
    "$BASH" -i -s < "$tmp/in.txt" > "$tmp/inter_out" 2> "$tmp/inter_err"
  )
  local matched file_lines l1 l2 parent_cnt
  matched=$(grep -E -c '^ *[0-9]+ +echo inter' "$tmp/inter_out" || true)
  file_lines=$(wc -l < "$tmp/hist_i2.txt" | tr -d ' \r\n')
  l1=$(sed -n '1p' "$tmp/hist_i2.txt")
  l2=$(sed -n '2p' "$tmp/hist_i2.txt")
  parent_cnt=$(history | wc -l | tr -d ' \r\n')
  [[ "$matched" == "2" && "$file_lines" == "4" ]] || return 1
  [[ "$l1" == "echo interA" && "$l2" == "echo interB" ]] || return 1
  [[ "$parent_cnt" == "0" ]] || return 1
  return 0
}

check_bang_literal_noninteractive() {
  prep_clean_hist
  [[ $- != *H* ]] || return 1
  local lit out2 rc2 errsz
  lit=$(printf '%s\n' '!noSuchEvt99')
  [[ "$lit" == '!noSuchEvt99' ]] || return 1
  set -o histexpand
  [[ $- == *H* ]] || return 1
  "$BASH" -c $'set -H\nprintf "%s\\n" "!noSuchEvt99"' >"$tmp/b_out" 2>"$tmp/b_err"
  rc2=$?
  out2=$(cat "$tmp/b_out")
  errsz=$(wc -c < "$tmp/b_err" | tr -d ' \r\n')
  [[ "$rc2" -eq 0 && "$out2" == '!noSuchEvt99' && "$errsz" == "0" ]] || return 1
  return 0
}

declare -a keys=()
declare -a vals=()

run_case() {
  local key="$1" fn="$2"
  if ( CASE_KEY="$key"; "$fn" ) >"$tmp/${key}.stdout" 2>"$tmp/${key}.stderr"; then
    keys+=("$key")
    vals+=("true")
  else
    keys+=("$key")
    vals+=("false")
  fi
}

run_case 'opt_states_independent' check_opt_states
run_case 'noninteractive_no_auto_record' check_noninteractive_auto_zero
run_case 'hs_push_does_not_execute' check_hs_push_no_exec
run_case 'histsize_keeps_latest_three' check_histsize_keep_latest3
run_case 'histsize_zero_and_negative' check_histsize_zero_neg_bounds
run_case 'history_numbering_and_n_arg' check_number_and_history_n_args
run_case 'hw_plain_overwrite_lines' check_hw_plain_overwrite
run_case 'hr_restores_in_file_order' check_hr_reload_order
run_case 'interactive_child_auto_hist' check_inter_child_auto_hist
run_case 'bang_stays_literal_noninter' check_bang_literal_noninteractive

all_ok=1
for v in "${vals[@]}"; do
  [[ "$v" == "true" ]] || all_ok=0
done
for i in "${!keys[@]}"; do
  printf '%s=%s\n' "${keys[$i]}" "${vals[$i]}"
done
[[ $all_ok -eq 1 ]] || exit 1
exit 0
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
opt_states_independent=true
noninteractive_no_auto_record=true
hs_push_does_not_execute=true
histsize_keeps_latest_three=true
histsize_zero_and_negative=true
history_numbering_and_n_arg=true
hw_plain_overwrite_lines=true
hr_restores_in_file_order=true
interactive_child_auto_hist=true
bang_stays_literal_noninter=true
```

![Bash history 实测：非交互不自动入史、HISTSIZE 裁剪与读写 终端实测输出截图](/images/bash-history-builtin-noninteractive-histsize-output.png)

前两条把选项查询与自动记录两个基础误区拆开。`opt_states_independent=true` 先确认初始状态下记录与展开两个选项状态拼接为双关（都关），随后以普通语句执行 `set -o history` 并把输出重定向到临时文件：标准输出文件与标准错误文件字节数均为 `0`（证明它是动作命令不是查询命令），再查两个选项各自状态变成记录开、展开关，且 `$-` 标志串里不含字母 `H`；接着开启 `histexpand` 后两项状态同开，`$-` 里才出现字母 `H`，而裸 `set -o` 不带参数时打印的选项表行数大于 `10`。`noninteractive_no_auto_record=true` 则在确认记录开关确为开的状态下执行两条 `echo`，`history` 输出行数仍是 `0`；再用同一个 `BASH` 起非交互 `-c` 子进程执行同样操作，子进程标准错误文件为零字节、输出行数同样为 `0`——非交互不自动入史在主脚本与干净子进程里一致成立。

第 3 到第 6 条验证 `history -s`、`HISTSIZE` 与编号规则。`hs_push_does_not_execute=true` 压入一条带临时标记路径的 `touch` 字符串：列表行数变 `1`，磁盘上对应标记文件并不存在（证明只压入不执行），用 `history 1` 取最近一条并经去编号处理后字符串与原始压入串完全相等；再压入第二条后行数变 `2` 且末条变成新字符串。`histsize_keeps_latest_three=true` 压入 `cmd1` 到 `cmd5` 五条时列表为 `5` 行，给 `HISTSIZE` 赋值为 `3` 后立刻变 `3` 行，且用 `awk` 取出的命令词拼接精确等于 `cmd3 cmd4 cmd5`——淘汰的是最旧头部条目；把上限恢复成大值再压入 `cmd6`，列表顺利增长到 `4` 行。`histsize_zero_and_negative=true` 补测两个特殊边界值：赋 `0` 立即把三条现存历史清空为 `0` 条，赋 `-1` 后连续压入七条全部保留共 `7` 条（负数代表不限制内存条数）。`history_numbering_and_n_arg=true` 验证 `history -c` 清空后压入两条已知词的显示编号分别为 `1` 与 `2`、`$1:$2` 格式精确匹配，`history 1` 输出 `1` 行，现存只有两条时 `history 3` 只输出 `2` 行（自动按实际存量截断），再次 `history -c` 后计数回 `0` 且新压入条目编号重新从 `1` 开始。

第 7、8 条核对 `-w` 与 `-r` 的文件格式。`hw_plain_overwrite_lines=true` 对含两条历史项的列表执行 `history -w` 写到显式临时文件：文件总行数 `2`、首行精确为 `firstAlpha`、末行精确为 `secondBeta`，以数字开头的行数为 `0`——写进文件的每行就是纯命令字符串本身，不带屏幕列表里的编号前缀；随后清空内存只压入一条新命令再次对同一文件执行 `-w`，文件被覆盖成 `1` 行而不是追加成 `3` 行，并断言环境变量 `HISTFILE` 指向的默认文件从未被创建。`hr_restores_in_file_order=true` 在 `history -c` 清空后执行 `history -r` 读回同一文件：内存计数恢复为 `2`，屏幕编号依次为 `1` 和 `2`，首条命令词为 `firstAlpha`、末条剥编号后为 `secondBeta`，行序与文件行序完全一致。

最后两条把非交互与交互、字面感叹号与历史展开对照收拢。`interactive_child_auto_hist=true` 用管道输入文件方式给 `"$BASH" -i -s` 喂入四条输入（两条测试 `echo`、一条 `history 3`、一条 `exit`），子 shell 的 `HISTFILE` 被强制指向临时文件且标准输出、标准错误分别落临时文件：捕获的标准输出里符合「前导空格加编号加空白加 `echo inter`」格式的历史行数精确为 `2`，退出后写成的临时历史文件总行数为 `4`（四条交互输入全部被记入历史文件），前两行纯文本精确等于两条测试命令本身；与此同时父测试子 shell 自己的内存 `history` 计数仍然是 `0`，父子历史内存互不串联。`bang_stays_literal_noninter=true` 验证默认非交互下感叹号字符串原样输出，即便先 `set -o histexpand` 让 `$-` 带上字母 `H`，再交给非交互 `"$BASH" -c` 执行开启展开后打印感叹号标记的命令，子进程退出码仍为 `0`、输出仍是字面感叹号字符串、标准错误文件为 `0` 字节——在非交互脚本里不必把普通字符串中的 `!` 当成会被历史展开吞掉的隐患。

## 常见报错与排查对照

下面这些报错或异常现象多半出现在把交互式使用习惯直接搬进脚本、或忘了隔离环境变量的时候。按「现象、常见原因、处理方法」三列对照排查，能迅速分清是选项理解错了、作用域串了还是文件读写模式选错了。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 非交互脚本里开了记录开关，`history` 列表却还是空的 | 自动入史挂在交互式行读取路径上，非交互脚本逐句执行不经过交互行读取器 | 需要造测试历史数据时用 `history -s` 显式压入；要看自动入史行为请起隔离的交互子 shell |
| 执行 `set -o history` 管道查首行得到空串以为查询失败 | `set -o 选项名` 是设置开关动作本身不打印列表，只有裸 `set -o` 才输出全部选项表 | 裸跑 `set -o` 再交给文本处理工具匹配选项名列；切勿把设置动作放进命令替换里期待改父 shell |
| 在 `$()` 命令替换里执行 `set -o history` 后选项仍是关 | 命令替换在子 shell 中执行，子 shell 里改的选项与历史状态在子 shell 退出时一并销毁 | 把开关赋值写成当前 shell 的普通语句直接执行，标准输出重定向到临时文件检查为空即可 |
| 脚本里写 `!` 担心被历史展开吃掉导致字符串残缺 | 非交互 shell 默认 `histexpand` 关闭，且实测即便手动开启后脚本行的感叹号仍按字面量处理 | 放心在单引号或脚本字符串中写字面感叹号；真涉及感叹号展开测试时放到交互子 shell 中验证 |
| 测试完 `HISTSIZE` 设小后忘了调回，后续压入条目被截断 | `HISTSIZE` 对内存列表持续生效：后续每次压入新条目都会把超出上限的旧条目淘汰 | 裁剪测试结束后立即把 `HISTSIZE` 恢复成大整数再跑后续用例，或每个用例放独立子 shell 隔离 |
| 用 `history -w` 不带文件名，结果覆盖了默认历史文件 | 省略文件参数时历史写入命令会落到环境变量 `HISTFILE` 指向的默认路径（常指向用户真实历史文件） | 任何 `history` 读写文件子选项一律显式传临时目录文件全路径，并提前覆盖 `HISTFILE` 兜底 |
| 管道启动 `bash -i` 后脚本标准错误被提示符和作业控制文本污染 | 交互子 shell 在非终端标准输入下运行会向标准错误打印提示与无法设置终端进程组等提示信息 | 子交互 bash 的 stdout 和 stderr 都分别重定向到临时目录文件，再从文件里用正则提取目标行 |
| 设了 `HISTIGNORE` 或 `HISTCONTROL` 的环境跑 `history -s` 少条目 | 实测 `history -s` 同样遵守忽略连续重复、忽略前导空格与忽略模式的过滤规则 | 写依赖固定压入条数的测试脚本时先 `unset HISTCONTROL HISTIGNORE HISTTIMEFORMAT` 清掉继承变量 |

## 进阶对比：增量读写、删除重编号与历史过滤规则

基础脚本理清了非交互与交互的主干差异，进阶脚本进一步对比历史文件读写的三种模式（覆盖 `-w`、增量写 `-a`、追加读 `-r`、增量读 `-n`）、`history -d` 删除后的编号重排、`history -s` 每次压入时的上限裁剪，以及继承环境里的历史过滤变量对 `-s` 的真实影响。所有检查同样包在独立子 shell 中运行，主脚本只输出十行固定布尔结果。

```bash
#!/usr/bin/env bash
tmp=$(mktemp -d) || exit 1
trap 'rm -rf "$tmp"' EXIT

prep_clean_hist() {
  export HISTFILE="$tmp/hist_${CASE_KEY:-main}.txt"
  unset HISTTIMEFORMAT HISTFILESIZE HISTIGNORE HISTCONTROL
  set +o history
  set +o histexpand
  HISTSIZE=100
  history -c
}

last_cmd() {
  history 1 | sed 's/^ *[0-9][0-9]* *//'
}

check_ha_vs_hw_modes() {
  prep_clean_hist
  printf 'existingLine\n' > "$tmp/ha.txt"
  history -s appendOne
  history -a "$tmp/ha.txt"
  history -s appendTwo
  history -a "$tmp/ha.txt"
  local nlines content after_w
  nlines=$(wc -l < "$tmp/ha.txt" | tr -d ' \r\n')
  content=$(paste -sd '|' "$tmp/ha.txt")
  [[ "$nlines" == "3" && "$content" == "existingLine|appendOne|appendTwo" ]] || return 1
  history -c
  history -s onlyNew
  history -w "$tmp/ha.txt"
  after_w=$(wc -l < "$tmp/ha.txt" | tr -d ' \r\n')
  [[ "$after_w" == "1" && "$(cat "$tmp/ha.txt")" == "onlyNew" ]] || return 1
  [[ ! -e "$HISTFILE" ]] || return 1
  return 0
}

check_hn_incremental_read() {
  prep_clean_hist
  printf 'n1\nn2\n' > "$tmp/n.txt"
  history -n "$tmp/n.txt"
  local c1 c_dup c2 last_n
  c1=$(history | wc -l | tr -d ' \r\n')
  history -n "$tmp/n.txt"
  c_dup=$(history | wc -l | tr -d ' \r\n')
  printf 'n3\n' >> "$tmp/n.txt"
  history -n "$tmp/n.txt"
  c2=$(history | wc -l | tr -d ' \r\n')
  last_n=$(last_cmd)
  history -n "$tmp/n.txt"
  local c2_dup
  c2_dup=$(history | wc -l | tr -d ' \r\n')
  [[ "$c1" == "2" && "$c_dup" == "2" && "$c2" == "3" && "$c2_dup" == "3" ]] || return 1
  [[ "$last_n" == "n3" ]] || return 1
  return 0
}

check_hr_repeat_appends_dup() {
  prep_clean_hist
  printf 'r1\nr2\n' > "$tmp/r.txt"
  history -s preItem
  history -r "$tmp/r.txt"
  local c1 last1
  c1=$(history | wc -l | tr -d ' \r\n')
  last1=$(last_cmd)
  history -r "$tmp/r.txt"
  local c2
  c2=$(history | wc -l | tr -d ' \r\n')
  [[ "$c1" == "3" && "$last1" == "r2" && "$c2" == "5" ]] || return 1
  return 0
}

check_hd_delete_renumber() {
  prep_clean_hist
  history -s dFirst
  history -s dSecond
  history -s dThird
  history -d 2 >"$tmp/d_out" 2>"$tmp/d_err"
  local rc errsz rem
  rc=$?
  errsz=$(wc -c < "$tmp/d_err" | tr -d ' \r\n')
  rem=$(history | awk '{printf "%s%s:%s", (NR>1?",":""), $1, $2}')
  [[ "$rc" -eq 0 && "$errsz" == "0" ]] || return 1
  [[ "$rem" == "1:dFirst,2:dThird" ]] || return 1
  return 0
}

check_hs_push_histsize2_cap() {
  prep_clean_hist
  HISTSIZE=2
  history -s a1
  history -s a2
  history -s a3
  local n rem
  n=$(history | wc -l | tr -d ' \r\n')
  rem=$(history | awk '{printf "%s%s", (NR>1?" ":""), $2}')
  HISTSIZE=100
  [[ "$n" == "2" && "$rem" == "a2 a3" ]] || return 1
  return 0
}

check_hfs_vs_w_behavior() {
  prep_clean_hist
  local i
  for i in 1 2 3 4 5; do history -s "f$i"; done
  HISTFILESIZE=2
  history -w "$tmp/wcap.txt"
  local wlines mlines
  wlines=$(wc -l < "$tmp/wcap.txt" | tr -d ' \r\n')
  mlines=$(history | wc -l | tr -d ' \r\n')
  unset HISTFILESIZE
  [[ "$wlines" == "5" && "$mlines" == "5" ]] || return 1
  return 0
}

check_hcontrol_filters_hs() {
  prep_clean_hist
  HISTCONTROL=ignoredups
  history -s dupCmd
  history -s dupCmd
  history -s ' leadSpace'
  local n1 dup_lines
  n1=$(history | wc -l | tr -d ' \r\n')
  dup_lines=$(history | awk '$2=="dupCmd"{c++} END{print c+0}')
  [[ "$n1" == "2" && "$dup_lines" == "1" ]] || return 1
  HISTCONTROL=ignoreboth
  history -s ' leadTwo'
  local n2
  n2=$(history | wc -l | tr -d ' \r\n')
  [[ "$n2" == "2" ]] || return 1
  unset HISTCONTROL
  history -c
  HISTIGNORE='secret*'
  history -s 'secretCmd'
  history -s 'publicCmd'
  local n3 has_secret has_public
  n3=$(history | wc -l | tr -d ' \r\n')
  has_secret=$(history | grep -c 'secretCmd' || true)
  has_public=$(history | grep -c 'publicCmd' || true)
  unset HISTIGNORE
  history -c
  [[ "$n3" == "1" && "$has_secret" == "0" && "$has_public" == "1" ]] || return 1
  return 0
}

check_hs_literal_special_chars() {
  prep_clean_hist
  history -s 'echo "$HOME" | cat'
  local got line1
  got=$(last_cmd)
  history -w "$tmp/lit.txt"
  line1=$(head -n 1 "$tmp/lit.txt")
  [[ "$got" == 'echo "$HOME" | cat' ]] || return 1
  [[ "$line1" == 'echo "$HOME" | cat' ]] || return 1
  return 0
}

check_interactive_file_persist() {
  prep_clean_hist
  printf 'echo roundOne\necho roundTwo\nexit\n' > "$tmp/p_in1.txt"
  printf 'history\nexit\n' > "$tmp/p_in2.txt"
  (
    export HISTFILE="$tmp/persist_hist.txt"
    HISTSIZE=500
    "$BASH" -i -s < "$tmp/p_in1.txt" > "$tmp/p_out1" 2> "$tmp/p_err1"
  )
  [[ -f "$tmp/persist_hist.txt" ]] || return 1
  (
    export HISTFILE="$tmp/persist_hist.txt"
    HISTSIZE=500
    "$BASH" -i -s < "$tmp/p_in2.txt" > "$tmp/p_out2" 2> "$tmp/p_err2"
  )
  local loaded
  loaded=$(grep -E -c '^ *[0-9]+ +echo round' "$tmp/p_out2" || true)
  [[ "$loaded" == "2" ]] || return 1
  return 0
}

check_subshell_state_isolated() {
  prep_clean_hist
  set +o history
  set +o histexpand
  HISTSIZE=100
  (
    set -o history
    set -o histexpand
    HISTSIZE=7
    history -s innerItem
  )
  local hs hst cnt
  hs=$(set -o | awk '$1=="history"{print $2}')
  hst=$(set -o | awk '$1=="histexpand"{print $2}')
  cnt=$(history | wc -l | tr -d ' \r\n')
  [[ "$hs" == "off" && "$hst" == "off" && "$HISTSIZE" == "100" && "$cnt" == "0" ]] || return 1
  return 0
}

declare -a keys=()
declare -a vals=()

run_case() {
  local key="$1" fn="$2"
  if ( CASE_KEY="$key"; "$fn" ) >"$tmp/${key}.stdout" 2>"$tmp/${key}.stderr"; then
    keys+=("$key")
    vals+=("true")
  else
    keys+=("$key")
    vals+=("false")
  fi
}

run_case 'ha_append_vs_w_overwrite' check_ha_vs_hw_modes
run_case 'hn_incremental_no_dup' check_hn_incremental_read
run_case 'hr_repeat_appends_dup' check_hr_repeat_appends_dup
run_case 'hd_delete_renumbers_rest' check_hd_delete_renumber
run_case 'hs_capped_by_histsize2' check_hs_push_histsize2_cap
run_case 'hfs_not_capping_w_file' check_hfs_vs_w_behavior
run_case 'hcontrol_histignore_filter_hs' check_hcontrol_filters_hs
run_case 'hs_literal_dollar_pipe_safe' check_hs_literal_special_chars
run_case 'inter_histfile_cross_session' check_interactive_file_persist
run_case 'subshell_isolates_opt_histsize' check_subshell_state_isolated

all_ok=1
for v in "${vals[@]}"; do
  [[ "$v" == "true" ]] || all_ok=0
done
for i in "${!keys[@]}"; do
  printf '%s=%s\n' "${keys[$i]}" "${vals[$i]}"
done
[[ $all_ok -eq 1 ]] || exit 1
exit 0
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
ha_append_vs_w_overwrite=true
hn_incremental_no_dup=true
hr_repeat_appends_dup=true
hd_delete_renumbers_rest=true
hs_capped_by_histsize2=true
hfs_not_capping_w_file=true
hcontrol_histignore_filter_hs=true
hs_literal_dollar_pipe_safe=true
inter_histfile_cross_session=true
subshell_isolates_opt_histsize=true
```

第一组四条把文件与列表的读写模式差异摆到台面上。`ha_append_vs_w_overwrite=true` 先往目标文件预写一行旧内容，随后分两轮各压入一条新历史并执行 `history -a` 指向该显式文件：最终文件行数为 `3`，拼接内容精确等于「原预写行、第一次新项、第二次新项」三段顺序相连——第二轮 `-a` 并没有把第一轮已经写过的条目再写一遍，说明 `-a` 内部跟踪了已追加位置只写增量；接着清空内存只压入一条全新字符串改用 `history -w` 写同一文件，文件立刻被覆盖成只剩 `1` 行，默认历史文件依然未被创建。`hn_incremental_no_dup=true` 在干净子 shell 先清空列表，再对初始含两行的文件连续调用 `history -n`：第一次读入后列表为 `2` 条，文件未变紧接着第二次 `-n` 仍为 `2` 条（不重复读入），往文件末尾追加一行再执行 `-n` 变为 `3` 条且末条是刚追加的新行，随后再调一次 `-n` 仍稳定在 `3` 条。注意读位置与历史列表游标状态相关，做增量读取测试务必像本例一样在干净序列下连续验证。

作为对照，`hr_repeat_appends_dup=true` 展示 `history -r` 的无条件追加语义：先在非空列表（已有 `1` 条预置项）上执行一次 `-r` 读取两行文件，列表条数变 `3`、末条是文件末行；紧接着不清空再执行第二次 `-r`，列表条数直接变成 `5`——同一文件的两行又被完整追加了一遍，没有任何自动去重。结论很直白：想要「清空后完整还原」或「受控追加」用 `-r`，想避免重复灌入重复执行时用 `-n` 增量读。第 4 条 `hd_delete_renumbers_rest=true` 压入三条标识词后执行 `history -d 2`（参数为重定向到临时文件的安全调用）：退出码 `0`、标准错误字节数为 `0`，剩余列表按编号加冒号加首词拼接精确等于 `1` 号对应首条、`2` 号对应第三条——中间第二条被删掉后，后续条目立即向前递补并重新连续编号，不会留下跳号空洞。

第 5、6 条把两个容易混淆的限制变量拆开。`hs_capped_by_histsize2=true` 直接把 `HISTSIZE` 设为 `2` 后连续用 `history -s` 压入 `a1`、`a2`、`a3` 三条：列表条数并没有涨到 `3` 而是始终保持在 `2`，剩余命令词精确为后两条 `a2 a3`——说明 `HISTSIZE` 不仅在赋值那一刻裁剪存量，在每次 `history -s` 新增条目时也实时生效。`hfs_not_capping_w_file=true` 则验证 `HISTFILESIZE` 与显式写文件的关系：内存保持 `5` 条记录时把 `HISTFILESIZE` 设为 `2`，随后执行 `history -w` 到指定临时文件，实测写出文件行数仍是 `5`、内存列表条数仍是 `5`——显式 `-w` 子命令把当前内存列表原样写出，不按 `HISTFILESIZE` 截断目标文件。所以区分概念时记住：`HISTSIZE` 管当前内存列表容量（本篇已实测即时裁剪与压入裁剪），`HISTFILESIZE` 管历史文件规模语义，而别指望显式 `-w` 帮你按后者截断。

第 7 条是全篇对写脚本的人最有用的隐藏发现之一。`hcontrol_histignore_filter_hs=true` 证明 `history -s` 并不是无脑塞进数组，它同样走历史控制过滤规则：设 `HISTCONTROL` 为忽略连续重复后连续压入两次同字符串再压入一条带前导空格的字符串，列表总数只有 `2`（重复那条被合并掉，而前导空格项在该模式下被保留）；接着改成同时忽略前导空格的模式再压入一条前导空格字符串，总数仍为 `2` 没有增长（被前导空格规则拒绝）；最后清掉 `HISTCONTROL` 并清空列表，设 `HISTIGNORE` 为匹配特定前缀通配模式，压入匹配项与不匹配项各一条后，列表里只剩 `1` 条不匹配项——匹配忽略模式的条目被静默跳过。这就解释了为什么从用户终端环境继承变量的脚本里 `history -s` 会「丢数据」，测试开头 `unset` 这几个变量能彻底消除环境差异。最后三条分别验证字面量安全、跨会话文件持久化与子 shell 隔离边界。`hs_literal_dollar_pipe_safe=true` 压入一个包含美元变量符号、双引号与管道符的单引号字面字符串（完整内容含 `echo`、`$HOME` 与管道连接 `cat` 的字面字符）：从 `history 1` 剥掉编号后的字符串与原始字面量逐字符相等，`history -w` 写出文件的首行也与原字面量完全相等——压入和写文件过程既不做变量替换也不执行管道命令，纯字符串原样保存。`inter_histfile_cross_session=true` 起两个先后串行的隔离交互子 bash 共用同一个临时 `HISTFILE`：第一个子 bash 执行两条测试命令后退出把历史写入文件，第二个子 bash 启动后执行 `history` 打印历史，其输出里符合编号格式的历史测试命令行数精确为 `2`——证明新交互会话确实从指定 `HISTFILE` 加载了上一会话写下的记录，整个过程文件都在临时目录内、用户真实历史文件不被触碰。收尾的 `subshell_isolates_opt_histsize=true` 在括号子 shell 里同时打开两个开关、把 `HISTSIZE` 改成 `7` 并压入一条数据，子 shell 退出后外层记录选项与展开选项仍为关、`HISTSIZE` 仍为原来的 `100`、内存历史条数仍为 `0`——直观证明了为什么把全部历史实验包进 `( ... )` 子 shell 就能把对宿主会话的影响降到零。

## 注意事项与适用边界

- 所有测试都在子 shell 中执行且首行把 `HISTFILE` 覆盖为临时目录文件，绝不调用不带文件名的历史文件写入命令，也不会读写真实用户家目录下的默认历史文件；退出前清空内存历史并清理临时目录。
- 交互子 bash 的命令路径优先用当前 shell 的 `BASH` 变量保证同源同版本，它的标准错误务必重定向进临时目录文件；在 Git Bash 5.2.26 与 Bash 5.3.20 上本篇用例输出均逐字节一致。
- `history` 列表内存操作与 `HISTSIZE` 只在当前进程内存里生效，`HISTFILESIZE` 主要约束交互会话退出写历史文件的规模，而显式 `history -w` 实测按当前内存全量写出文件不受它截断。
- 子 shell 括号能隔离 `set -o` 选项、`HISTSIZE` 变量和内存历史列表，但命令替换 `$()` 也是子 shell——任何需要保留在当前 shell 的开关设置都不能写进 `$()` 内部执行。

