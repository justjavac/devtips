---
title: Bash GLOBIGNORE 实测：dotglob 隐式联动与过滤边界陷阱
slug: bash-globignore-patterns-dotglob-interaction
summary: 非空 GLOBIGNORE 自动开 dotglob，赋空串不关、unset 必关，通配过滤按全路径匹配
category: bash-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-09-04'
publishedAt: '2026-09-04'
tags:
- bash
- globignore
- shell
- glob
---

Bash 内建变量 GLOBIGNORE 用冒号分隔的模式列表过滤通配展开结果，但它会在赋值时悄悄改动 shopt 的 dotglob 选项，本文在 Bash 5.3.20 与 Git Bash 5.2.26 双端实测它与 dotglob、nullglob 的联动规则与边界。

写 shell 脚本遍历目录文件时，大多数人最熟悉的是 `*` 不展开点开头的隐藏文件、没匹配到东西时保留字面模式这两条默认规则，于是有人想用 GLOBIGNORE 排除掉 `*.log` 之类的临时文件，以为只是给 `*` 加了一个简单的排除黑名单。实测下来这个变量远没有「静默黑名单」那么单纯：只要给它赋了一个非空字符串，Bash 内部的变量变更钩子就会立刻替你执行一次打开 dotglob 的动作。结果是原本根本不该出现在 `*` 里的 `.config`、`.hidden` 等点开头条目突然全部混进了数组和 for 循环，而你只以为自己排除了一个普通后缀。在真实项目目录里，这意味着脚本可能把 `.git` 目录、`.env` 配置、编辑器隐藏配置等敏感隐藏项一起卷进批处理命令，造成非常难排查的误操作。

更隐蔽的是清理现场时的状态不对称。很多人用完 GLOBIGNORE 后随手写一句把变量赋成空字符串，以为环境就恢复了，结果忽略列表确实清空了，但 dotglob 还开着，隐藏文件照样全部展开出来；反过来如果改用 `unset` 取消变量本身，Bash 又会把 dotglob 直接关掉——而且我们专门用对照实验验证了：`unset` 关闭 dotglob 并不区分「这个 dotglob 是之前被 GLOBIGNORE 自动打开的」还是「用户脚本开头手动 shopt 打开的」，即使变量从未设置过，在手动打开 dotglob 后执行 `unset GLOBIGNORE` 也会把它关掉。同时大家常担心的「忽略模式是否忽略隐藏文件」也有反直觉答案：GLOBIGNORE 里的 `*.log` 会连点开头的 `.hidden.log` 一起滤掉，某些隐藏日志没被滤掉往往只是因为文件名根本没有 `.log` 后缀（比如以 `dotlog` 结尾的 `.dotlog`），而不是通配符规则放过了它。

当过滤条件与目录层级、空匹配行为叠加时，还会冒出两个脚本级风险。第一是 `GLOBIGNORE` 里的模式是按**整条候选路径字符串**匹配且星号不跨斜杠 `/`，所以写 `*.log` 只能过滤候选串中没有斜杠的顶层名，对带目录前缀的候选路径（比如子目录下的日志路径）根本不起作用；`**` 写进 GLOBIGNORE 也不会像 globstar 那样无限跨目录。第二是当 `GLOBIGNORE` 把所有候选全部过滤光时，若 `nullglob` 关闭，通配表达式不会消失而是原样保留成字面星号字符串，紧接着 for 循环就会拿着一个不存在的文件名去执行命令。本文所有结论都经过 Bash 5.3.20 与 Git Bash 5.2.26 双端逐字节一致复核，并在脚本中给出了干净可靠的现场恢复与防空转写法。

## 操作与核心参数

下面核心代码先建好 4 个普通条目和 3 个隐藏条目的固定测试目录，在 LC_ALL=C 字典序下用 8 个相互隔离的子 shell 分别演示基准星号展开、设非空 GLOBIGNORE 自动开启 dotglob、赋空串保留 dotglob、unset 关掉 dotglob（含预先手动开 dotglob 的对照）、显式点星号过滤，以及 GLOBIGNORE 为全星号时 nullglob 关开两种结果。

```bash
export LC_ALL=C
tmp=$(mktemp -d)
trap 'cd /; rm -rf "$tmp"' EXIT
mkdir -p "$tmp/subdir"
touch "$tmp/a.txt" "$tmp/b.log" "$tmp/c.md" "$tmp/.hidden" "$tmp/.config" "$tmp/.dotlog"
cd "$tmp" || exit 1

( arr=(*); IFS=,; printf 'baseline: count=%d items=%s\n' "${#arr[@]}" "${arr[*]}" )
( GLOBIGNORE='*.log'; shopt -q dotglob; dgrc=$?; arr=(*); IFS=,; printf 'gi_log: dotglob_rc=%d count=%d items=%s\n' "$dgrc" "${#arr[@]}" "${arr[*]}" )
( GLOBIGNORE='*.log'; GLOBIGNORE=''; shopt -q dotglob; dgrc=$?; arr=(*); IFS=,; printf 'gi_empty: dotglob_rc=%d count=%d items=%s\n' "$dgrc" "${#arr[@]}" "${arr[*]}" )
( GLOBIGNORE='*.log'; unset GLOBIGNORE; shopt -q dotglob; dgrc=$?; arr=(*); IFS=,; printf 'gi_unset: dotglob_rc=%d count=%d items=%s\n' "$dgrc" "${#arr[@]}" "${arr[*]}" )
( shopt -s dotglob; GLOBIGNORE='b.log'; unset GLOBIGNORE; shopt -q dotglob; dgrc=$?; printf 'manual_dotglob_after_unset_rc=%d\n' "$dgrc" )
( GLOBIGNORE='.config'; arr=(.*); IFS=,; printf 'dotstar_filtered: count=%d items=%s\n' "${#arr[@]}" "${arr[*]}" )
( shopt -u nullglob; GLOBIGNORE='*'; arr=(*); printf 'nullglob_off: count=%d first=%s\n' "${#arr[@]}" "${arr[0]}" )
( shopt -s nullglob; GLOBIGNORE='*'; arr=(*); printf 'nullglob_on: count=%d\n' "${#arr[@]}" )
exit 0
```

| 实测展开结果与边界 | 对 dotglob 与候选的影响 | 实测展开结果与边界 |
|---|---|---|
| 未设置 `GLOBIGNORE` | 变量处于未设置状态，不触发任何变量变更钩子，保持 `dotglob` 原状态 | 默认 `dotglob` 关闭时 `*` 展开 4 个非隐藏项（含目录 `subdir`），隐藏文件不出现 |
| `GLOBIGNORE` 赋非空值 | 立即隐式打开 `dotglob`（每次非空赋值都触发，包括重复赋同一个值） | 设 `'*.log'` 后 `dotglob` 查询返回码变 0，`*` 把 `.config` 等隐藏项全部纳入候选再过滤 |
| `GLOBIGNORE` 赋空字符串 | 变量仍保持「已设置但值为空」状态，只清空忽略列表，**不改变** `dotglob` 开关 | 承接非空设置后赋空串，`dotglob` 仍为开启状态，`*` 展开全部 7 个条目含 3 个隐藏项 |
| `unset GLOBIGNORE` | 取消变量本身并触发钩子，无条件把 `dotglob` 关闭 | 即使用户先前手动 `shopt -s dotglob` 过也会被关掉；`dotglob` 查询返回码回到 1 |
| 显式点开头的候选 `.*` | 候选模式本身以点开头，与 GLOBIGNORE 过滤共同决定最终列表，不含 `.` 和 `..` | GLOBIGNORE 只忽略 `.config` 时，arr=(.*) 展开只剩 `.dotlog` 和 `.hidden` 两项，不含当前与上级目录 |
| `nullglob` 与全过滤 | 只决定「所有候选都被 GLOBIGNORE 滤光」之后是否保留原通配字面串 | `GLOBIGNORE` 为 `*` 时：`nullglob` 关则 arr=(*) 长度为 1 且元素是字面星号；开则长度为 0 |
| 含斜杠或冒号的模式 | 模式间严格用英文冒号分隔（空格是模式一部分不自动去除），按完整候选串匹配 | 星号不跨 `/`；`*.log` 滤不掉候选串为 `d1/x.log` 的项，而模式里冒号后多空格会让空格参与匹配 |

## 构建目录批量清理脚本防止误删隐藏文件

假设你要写一个清理脚本，批量处理构建输出目录下的普通文件（压缩、移动或删除非日志文件），你想到用 GLOBIGNORE 把 `*.log` 排除掉。如果你直接在脚本开头写 `GLOBIGNORE` 赋 `'*.log'`，紧接着写 `for f in *; do ...`，那么因为 dotglob 被连带打开，目录里的隐藏配置文件会全部进入循环体——本想只跳过日志文件，结果把原本永远看不到的配置目录也处理了一遍。更糟的是如果中途某段逻辑又把 GLOBIGNORE 赋成空串「解除过滤」，dotglob 依然开着，循环立刻把日志文件和隐藏文件全都放进来。如果清理逻辑直接对这个列表执行删除命令，后果可想而知。

稳妥的工程做法有两层。第一层是隔离与状态恢复：把临时修改 GLOBIGNORE 和 shopt 的代码放进 `( ... )` 子 shell 里执行，或者进入代码块前先记录当时的 `dotglob` 开关状态和 `GLOBIGNORE` 是否存在、原值是什么，退出前**先恢复 GLOBIGNORE 变量再最后恢复 dotglob 开关**（顺序不能反，因为恢复非空 GLOBIGNORE 会顺带把 dotglob 又打开），绝不用赋空串或指望 unset 帮你恢复用户原有的 dotglob 状态。第二层是候选列表本身的确定性：如果你只想忽略普通日志又绝不想看到隐藏文件，可以在设好 GLOBIGNORE 后显式执行 `shopt -u dotglob` 把开关关掉——实测关掉 dotglob 后 GLOBIGNORE 的过滤依然生效而 `*` 不再碰隐藏文件，这在本篇进阶脚本里已验证得到 `a.txt,c.md,subdir` 三项。同时建议配套开启 `nullglob`，或者至少在循环里保留 `[[ -e "$f" ]]` 存在性检查，防止过滤后列表为空时拿到字面星号字符串去误碰文件系统。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
export LC_ALL=C
unset GLOBIGNORE
shopt -u dotglob nullglob 2>/dev/null

tmp=$(mktemp -d)
trap 'cd /; rm -rf "$tmp"' EXIT

mkdir -p "$tmp/base/subdir" "$tmp/logtest" || exit 1
touch "$tmp/base/a.txt" "$tmp/base/b.log" "$tmp/base/c.md" "$tmp/base/.hidden" "$tmp/base/.config" "$tmp/base/.dotlog" || exit 1
touch "$tmp/logtest/b.log" "$tmp/logtest/.hidden.log" "$tmp/logtest/.dotlog" "$tmp/logtest/keep.txt" || exit 1

check_baseline_star_nonhidden_only() (
  cd "$tmp/base" 2>/dev/null || exit 1
  [[ ! -v GLOBIGNORE ]] || exit 1
  shopt -q dotglob && exit 1
  shopt -q nullglob && exit 1
  arr=(*)
  IFS=,
  joined="${arr[*]}"
  unset IFS
  [ "${#arr[@]}" -eq 4 ] && [ "$joined" = 'a.txt,b.log,c.md,subdir' ] && [ -d subdir ] && [ -f a.txt ]
)

check_nonempty_globignore_enables_dotglob() (
  cd "$tmp/base" 2>/dev/null || exit 1
  shopt -u dotglob
  GLOBIGNORE='*.log'
  shopt -q dotglob || exit 1
  arr=(*)
  IFS=,
  joined="${arr[*]}"
  unset IFS
  [ "${#arr[@]}" -eq 6 ] && [ "$joined" = '.config,.dotlog,.hidden,a.txt,c.md,subdir' ]
)

check_star_log_keeps_dotlog_filters_hiddenlog() (
  cd "$tmp/logtest" 2>/dev/null || exit 1
  [[ .hidden.log == *.log ]] || exit 1
  [[ .dotlog != *.log ]] || exit 1
  GLOBIGNORE='*.log'
  arr1=(*)
  GLOBIGNORE='*.log:.*.log'
  arr2=(*)
  IFS=,
  j1="${arr1[*]}"
  j2="${arr2[*]}"
  unset IFS
  [ "${#arr1[@]}" -eq 2 ] && [ "$j1" = '.dotlog,keep.txt' ] && [ "$j2" = '.dotlog,keep.txt' ]
)

check_empty_assign_keeps_dotglob_on() (
  cd "$tmp/base" 2>/dev/null || exit 1
  shopt -u dotglob
  GLOBIGNORE='*.log'
  shopt -q dotglob || exit 1
  GLOBIGNORE=''
  [[ -v GLOBIGNORE ]] || exit 1
  shopt -q dotglob || exit 1
  arr=(*)
  IFS=,
  joined="${arr[*]}"
  unset IFS
  [ "${#arr[@]}" -eq 7 ] && [ "$joined" = '.config,.dotlog,.hidden,a.txt,b.log,c.md,subdir' ]
)

check_unset_globignore_disables_dotglob() (
  cd "$tmp/base" 2>/dev/null || exit 1
  shopt -u dotglob
  GLOBIGNORE='*.log'
  shopt -q dotglob || exit 1
  unset GLOBIGNORE
  [[ ! -v GLOBIGNORE ]] || exit 1
  shopt -q dotglob && exit 1
  arr=(*)
  IFS=,
  joined="${arr[*]}"
  unset IFS
  [ "${#arr[@]}" -eq 4 ] && [ "$joined" = 'a.txt,b.log,c.md,subdir' ]
)

check_unset_overrides_manual_dotglob() (
  shopt -s dotglob
  shopt -q dotglob || exit 1
  GLOBIGNORE='b.log'
  unset GLOBIGNORE
  shopt -q dotglob && exit 1
  (
    shopt -s dotglob
    unset GLOBIGNORE
    if shopt -q dotglob; then exit 1; fi
  ) || exit 1
  [ 0 -eq 0 ]
)

check_explicit_dotstar_filtered_by_globignore() (
  cd "$tmp/base" 2>/dev/null || exit 1
  GLOBIGNORE='.config'
  arr=(.*)
  IFS=,
  joined="${arr[*]}"
  unset IFS
  [ "${#arr[@]}" -eq 2 ] && [ "$joined" = '.dotlog,.hidden' ] && [ "${arr[0]}" != '.' ] && [ "${arr[1]}" != '..' ]
)

check_gi_star_nullglob_off_literal_star() (
  cd "$tmp/base" 2>/dev/null || exit 1
  shopt -u nullglob
  GLOBIGNORE='*'
  arr=(*)
  [ "${#arr[@]}" -eq 1 ] && [ "${arr[0]}" = '*' ] && [ ! -e "${arr[0]}" ]
)

check_gi_star_nullglob_on_zero_items() (
  cd "$tmp/base" 2>/dev/null || exit 1
  shopt -s nullglob
  GLOBIGNORE='*'
  arr=(*)
  cnt=0
  for f in *; do
    cnt=$((cnt + 1))
  done
  [ "${#arr[@]}" -eq 0 ] && [ "$cnt" -eq 0 ]
)

check_subshell_isolation_and_colon_space_literal() (
  shopt -u dotglob
  shopt -u nullglob
  (
    cd "$tmp/base" 2>/dev/null || exit 1
    GLOBIGNORE='b.log'
    shopt -s dotglob
    shopt -s nullglob
  ) || exit 1
  if shopt -q dotglob || shopt -q nullglob || [[ -v GLOBIGNORE ]]; then
    exit 1
  fi
  cd "$tmp/base" 2>/dev/null || exit 1
  GLOBIGNORE='*.txt: *.log'
  arr=(*)
  IFS=,
  joined="${arr[*]}"
  unset IFS
  [ "${#arr[@]}" -eq 6 ] && [ "$joined" = '.config,.dotlog,.hidden,b.log,c.md,subdir' ]
)

names=(
  baseline_star_nonhidden_only
  nonempty_globignore_enables_dotglob
  star_log_keeps_dotlog_filters_hiddenlog
  empty_assign_keeps_dotglob_on
  unset_globignore_disables_dotglob
  unset_overrides_manual_dotglob
  explicit_dotstar_filtered_by_globignore
  gi_star_nullglob_off_literal_star
  gi_star_nullglob_on_zero_items
  subshell_isolation_and_colon_space_literal
)
fns=(
  check_baseline_star_nonhidden_only
  check_nonempty_globignore_enables_dotglob
  check_star_log_keeps_dotlog_filters_hiddenlog
  check_empty_assign_keeps_dotglob_on
  check_unset_globignore_disables_dotglob
  check_unset_overrides_manual_dotglob
  check_explicit_dotstar_filtered_by_globignore
  check_gi_star_nullglob_off_literal_star
  check_gi_star_nullglob_on_zero_items
  check_subshell_isolation_and_colon_space_literal
)

all_ok=1
for i in "${!names[@]}"; do
  if "${fns[$i]}"; then
    printf '%s=true\n' "${names[$i]}"
  else
    printf '%s=false\n' "${names[$i]}"
    all_ok=0
  fi
done
if [ "$all_ok" -eq 1 ]; then exit 0; else exit 1; fi
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
baseline_star_nonhidden_only=true
nonempty_globignore_enables_dotglob=true
star_log_keeps_dotlog_filters_hiddenlog=true
empty_assign_keeps_dotglob_on=true
unset_globignore_disables_dotglob=true
unset_overrides_manual_dotglob=true
explicit_dotstar_filtered_by_globignore=true
gi_star_nullglob_off_literal_star=true
gi_star_nullglob_on_zero_items=true
subshell_isolation_and_colon_space_literal=true
```

![Bash GLOBIGNORE 实测：dotglob 隐式联动与过滤边界陷阱 终端实测输出截图](/images/bash-globignore-patterns-dotglob-interaction-output.png)

前三行奠定基准事实并纠正关于隐藏文件匹配的最大误解。`baseline_star_nonhidden_only=true` 先确认在脚本开头统一 `unset GLOBIGNORE` 并关闭 `dotglob`、`nullglob` 的干净环境里，`*` 展开恰好是 4 个元素，用逗号拼接精确为 `'a.txt,b.log,c.md,subdir'`；断言里同时用 `-d` 检查 `subdir` 是目录、`-f` 检查 `a.txt` 是普通文件，提醒读者 `*` 从来不是「只匹配文件」，子目录名一样会被展开进数组，处理前需要 `-f` 区分。`nonempty_globignore_enables_dotglob=true` 验证隐式副作用：先手动确认 `dotglob` 关闭，执行把 GLOBIGNORE 赋值为 `'*.log'` 的非空赋值后，`shopt -q dotglob` 退出码立刻变成 0（开启），arr=(*) 长度变成 6，逗号拼接精确为 `'.config,.dotlog,.hidden,a.txt,c.md,subdir'`——三个点开头的隐藏项全部进来了，而普通 `b.log` 被成功滤掉，只剩 `c.md` 等其他非隐藏项。`star_log_keeps_dotlog_filters_hiddenlog=true` 专门解开「为什么 `.dotlog` 没被 `*.log` 滤掉」这个谜题：脚本先用双中括号模式匹配证明 `.hidden.log` 匹配 `*.log` 而 `.dotlog` 不匹配 `*.log`——原因是 `.dotlog` 这个文件名的字符是点、`d`、`o`、`t`、`l`、`o`、`g`，末尾三个字符是 `log` 而前面紧挨着的是字母 `t` 而不是点，它根本就不以 `.log` 结尾！在单独准备的测试目录（含 `b.log`、`.hidden.log`、`.dotlog`、`keep.txt` 四项）里，`GLOBIGNORE` 赋 `'*.log'` 后 arr=(*) 精确得到 2 项 `'.dotlog,keep.txt'`，也就是说 `*.log` 连点开头的 `.hidden.log` 都滤掉了，唯独放过了名字里根本没有 `.log` 后缀的 `.dotlog`；紧接着改成 `'*.log:.*.log'` 双模式结果一模一样。这直接推翻「GLOBIGNORE 的星号模式不碰隐藏文件」的直觉：实测在 dotglob 开启或手动关闭 dotglob 两种情况下，GLOBIGNORE 的模式匹配都对点开头的候选名生效，滤不滤只取决于候选字符串能不能匹配上模式字面结构。

第四、第五、第六行用严格对照实验把 GLOBIGNORE 赋空串与 `unset GLOBIGNORE` 的区别彻底钉死，并且纠正了关于「手动开启来源会被保留」的猜测。`empty_assign_keeps_dotglob_on=true` 承接先赋 `'*.log'` 的状态再赋空字符串：变量仍然处于已设置状态（`[[ -v GLOBIGNORE ]]` 为真），但忽略模式列表已经空了，所以 `b.log` 回来了；关键是 `shopt -q dotglob` 依然返回 0，结果 arr=(*) 得到 **7** 个元素 `'.config,.dotlog,.hidden,a.txt,b.log,c.md,subdir'`，隐藏文件一个不少地全在里面。`unset_globignore_disables_dotglob=true` 在同样先开 dotglob 的前提下执行 `unset GLOBIGNORE`：变量变成未设置（`-v` 检查为假），`shopt -q dotglob` 返回 1（关闭），arr=(*) 恢复到干净的 4 项 `'a.txt,b.log,c.md,subdir'`。`unset_overrides_manual_dotglob=true` 进一步检验了很多人直觉上以为的「手动提前开启的 dotglob 会不会逃过 unset 恢复」——实测结果是否定答案：子 shell 里先手动 `shopt -s dotglob` 把开关打开（确认查询返回 0），再设 GLOBIGNORE 为 `'b.log'`，随后执行 `unset GLOBIGNORE`，查询 `dotglob` 返回 1 已关闭；连从未碰过 GLOBIGNORE 内容、只在干净内层子 shell 里手动开 `dotglob` 再立刻 `unset GLOBIGNORE` 的极端对照组，`dotglob` 同样被关掉了。另外补充探针在 5.2 与 5.3 上还测了「自动开 dotglob 后再显式 `shopt -s dotglob` 一次再 unset」的场景，结果依旧是被关掉。所以结论非常干脆：在 Bash 5.2.26 与 5.3.20 上，`dotglob` 并不记录「是谁开的」来源标签，规则只有三条——非空赋值必开、赋空串不动开关、`unset` 必关。想要恢复进入前的 dotglob 状态，唯一可靠办法是自己先快照 `shopt -q` 结果并在结束时显式恢复。

第七到第九行处理显式点模式与 `nullglob` 空匹配交叉点。`explicit_dotstar_filtered_by_globignore=true` 设 GLOBIGNORE 为 `'.config'` 后使用显式以点开头的候选模式 arr=(.*)：结果数组长度精确为 2，逗号拼接为 `'.dotlog,.hidden'`，`.config` 被过滤掉，同时元素里既没有 `.` 当前目录也没有 `..` 上级目录（脚本同时检查了数组第 0、1 个元素不等于这两个特殊目录名）。`gi_star_nullglob_off_literal_star=true` 演示过滤到全空的危险默认态：GLOBIGNORE 赋 `'*'` 且手动 `shopt -u nullglob` 确保 `nullglob` 关闭时执行 arr=(*)，数组长度不是 0 而是 **1**，唯一元素就是字面字符串 `'*'`，而且 `[ ! -e ... ]` 为真证明当前目录下根本不存在名叫 `*` 的真实文件！原因与 GLOBIGNORE 无关候选数量无关，而是 Bash 通配展开的兜底规则：只要一个通配模式经过所有过滤后一个文件名都没剩下，`nullglob` 关闭时 Bash 就把模式原文当普通字符串返回。如果后续代码写 `for f in *; do rm "$f"; done` 或输出重定向 `> "$f"`，就会对着不存在的文件名报错或意外创建一个字面叫 `*` 的文件。`gi_star_nullglob_on_zero_items=true` 展示配套的干净解法：打开 `nullglob`（`shopt -s nullglob`）后保持同样的 GLOBIGNORE 全星号过滤，arr=(*) 长度精确为 0，而且直接写 `for f in *` 循环计数器跑完是 0 次——循环体一次都不执行，彻底根除字面星号流入下游的问题。

最后一行验证子 shell 隔离和 GLOBIGNORE 冒号列表的「字面空格」陷阱。`subshell_isolation_and_colon_space_literal=true` 先在父作用域（函数子 shell 内）确认 `dotglob`、`nullglob` 关闭且 GLOBIGNORE 未设置，然后在内层子 shell 里改设 GLOBIGNORE、打开 `dotglob` 和 `nullglob` 并切目录：内层子 shell 退出后检查外层三个状态全部原封不动（`dotglob` 查询返回非 0、`nullglob` 返回非 0、`[[ ! -v GLOBIGNORE ]]` 成立），证明 `( ... )` 子 shell 对变量和 `shopt` 选项都有完整的隔离边界，是可以放心做临时过滤沙盒的机制。同一行的第二部分测试冒号分隔列表对空格的处理：设置 GLOBIGNORE 为含两个模式串的值 `'*.txt: *.log'`（注意冒号后面故意多打了一个空格），执行 arr=(*) 得到长度 6 的列表 `'.config,.dotlog,.hidden,b.log,c.md,subdir'`——`a.txt` 被第一个模式 `*.txt` 滤掉了，而 `b.log` **没有**被第二个模式滤掉！原因是 GLOBIGNORE 严格按英文冒号 `:` 切分模式列表，**不会**按 `IFS` 去切分或自动 trim 空格：第二个模式实际是首字符为空格、后面才是 `*.log` 的 `' *.log'`，它要求文件名以一个空格开头，自然匹配不上 `'b.log'`。所以写多个忽略模式时冒号两边千万别习惯性加空格，写成紧凑无空格的冒号分隔串才是正确姿势。所有 basic 测试函数体都放在独立子 shell 里执行并只在末尾输出固定键名的布尔结果，这也是整份脚本在双版本 Bash 上多轮运行逐字节一致的原因。

## 常见报错与排查对照

下表汇总在 Bash 5.2 与 5.3 中使用 GLOBIGNORE 时最容易出现的「看起来没报错但结果完全不对」以及误删隐藏文件、空匹配残留字面星号等典型故障现象与处理手段。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 设了忽略模式后隐藏文件突然全被处理 | 非空 GLOBIGNORE 赋值自动打开了 `dotglob`，`*` 候选列表纳入点开头条目 | 遍历前显式 `shopt -u dotglob`，或只用子 shell 隔离并在结束后恢复 dotglob 原状态 |
| 清空 GLOBIGNORE 后隐藏文件依然出现 | 用了赋空字符串方式清理，空赋值只清模式列表而不关闭 `dotglob` | 改用 `unset GLOBIGNORE` 或显式 `shopt -u dotglob`，并按脚本进入前快照恢复开关 |
| 手动开启的 dotglob 在 unset 后意外关闭 | 以为 Bash 会区分手动 dotglob 与 GLOBIGNORE 自动 dotglob 的来源 | 实测 `unset GLOBIGNORE` 一律关闭 dotglob；进入前先用 `shopt -q dotglob` 记录布尔状态事后恢复 |
| `.hidden.log` 被滤掉而以为 `*.log` 不碰点文件 | 误判 GLOBIGNORE 模式遵循普通隐藏文件首点规则，或把无 `.log` 后缀的 `.dotlog` 当成日志 | 记住 GLOBIGNORE 模式匹配点开头的候选；想专门忽略隐藏日志写 `.*.log`，忽略普通日志再并列写 `*.log` |
| 循环拿到字面 `*` 导致报文件不存在或误建文件 | 所有候选被 GLOBIGNORE 滤光且 `nullglob` 关闭，Bash 保留通配字面串 | 配合 `shopt -s nullglob` 使用，或在循环首行用 `[[ -e "$f" ]]` 做存在性判断，不存在则跳过 |
| 多级目录下 `*.log` 完全滤不掉子目录日志 | GLOBIGNORE 按完整候选路径串匹配且星号不跨 `/`，候选含目录前缀 | 不要指望 GLOBIGNORE 替代递归 find 过滤；用精确含斜杠模式或拿到数组后在循环里做条件过滤 |
| 冒号分隔模式第二条像失灵一样 | 在冒号后写了空格如 `'*.txt: *.log'`，空格成为第二条模式的字面字符 | 冒号两侧不要加空格，直接写成 `*.txt:*.log` 紧凑形式 |

## 进阶：全路径匹配语义与现场恢复模板

基础脚本覆盖了变量生命周期与 nullglob 核心交叉点，进阶脚本往四个更深处推进：GLOBIGNORE 模式本身匹配点开头的精确效果与反向利用、`dotglob` 手动关闭与重新赋值再触发的完整状态迁移、子 shell 与手动快照两种现场恢复模板，以及按整条路径字符串匹配时含斜杠模式和 globstar 的真实表现。

脚本在测试沙盒里准备了三组互不干扰的目录素材：7 项基础目录、4 项专门区分日志后缀的对照目录、以及带 `d1` 和 `d1/sub` 子目录的多级路径树；所有场景都在独立子 shell 中运行，统一 LC_ALL=C 保证排序确定，并在 Bash 5.3.20 与 Git Bash 5.2.26 上实测输出逐字节一致。

```bash
export LC_ALL=C
unset GLOBIGNORE
shopt -u dotglob nullglob 2>/dev/null

tmp=$(mktemp -d)
trap 'cd /; rm -rf "$tmp"' EXIT

mkdir -p "$tmp/base/subdir" "$tmp/logtest" "$tmp/tree/d1/sub" || exit 1
touch "$tmp/base/a.txt" "$tmp/base/b.log" "$tmp/base/c.md" "$tmp/base/.hidden" "$tmp/base/.config" "$tmp/base/.dotlog" || exit 1
touch "$tmp/logtest/b.log" "$tmp/logtest/.hidden.log" "$tmp/logtest/.dotlog" "$tmp/logtest/keep.txt" || exit 1
touch "$tmp/tree/top.log" "$tmp/tree/d1/x.log" "$tmp/tree/d1/keep.txt" "$tmp/tree/d1/sub/y.log" || exit 1

check_adv_hidden_log_pattern_variants() (
  cd "$tmp/logtest" 2>/dev/null || exit 1
  GLOBIGNORE='.*.log'
  a1=(*)
  GLOBIGNORE='.dotlog'
  a2=(*)
  GLOBIGNORE='.dotlog:.hidden.log'
  a3=(*)
  IFS=,
  j1="${a1[*]}"
  j2="${a2[*]}"
  j3="${a3[*]}"
  unset IFS
  [ "${#a1[@]}" -eq 3 ] && [ "$j1" = '.dotlog,b.log,keep.txt' ] && [ "${#a2[@]}" -eq 3 ] && [ "$j2" = '.hidden.log,b.log,keep.txt' ] && [ "${#a3[@]}" -eq 2 ] && [ "$j3" = 'b.log,keep.txt' ]
)

check_adv_gi_star_filters_dotstar_candidates() (
  cd "$tmp/base" 2>/dev/null || exit 1
  shopt -u dotglob
  GLOBIGNORE='*'
  shopt -s nullglob
  a=(*)
  b=(.*)
  [ "${#a[@]}" -eq 0 ] || exit 1
  [ "${#b[@]}" -eq 0 ] || exit 1
  shopt -u nullglob
  c=(.*)
  [ "${#c[@]}" -eq 1 ] && [ "${c[0]}" = '.*' ]
)

check_adv_dotstar_pattern_restores_plain_star() (
  cd "$tmp/base" 2>/dev/null || exit 1
  GLOBIGNORE='.*'
  shopt -q dotglob || exit 1
  a=(*)
  GLOBIGNORE='.config:.dotlog'
  b=(*)
  IFS=,
  j1="${a[*]}"
  j2="${b[*]}"
  unset IFS
  [ "${#a[@]}" -eq 4 ] && [ "$j1" = 'a.txt,b.log,c.md,subdir' ] && [ "${#b[@]}" -eq 5 ] && [ "$j2" = '.hidden,a.txt,b.log,c.md,subdir' ]
)

check_adv_manual_dotglob_off_keeps_filter() (
  cd "$tmp/base" 2>/dev/null || exit 1
  shopt -u dotglob
  GLOBIGNORE='*.log'
  shopt -u dotglob
  shopt -q dotglob && exit 1
  [[ "$GLOBIGNORE" == '*.log' ]] || exit 1
  arr=(*)
  IFS=,
  joined="${arr[*]}"
  unset IFS
  [ "${#arr[@]}" -eq 3 ] && [ "$joined" = 'a.txt,c.md,subdir' ]
)

check_adv_reassign_nonempty_reenables_dotglob() (
  shopt -u dotglob
  GLOBIGNORE='a.txt'
  shopt -q dotglob || exit 1
  shopt -u dotglob
  shopt -q dotglob && exit 1
  GLOBIGNORE=''
  shopt -q dotglob && exit 1
  GLOBIGNORE='a.txt'
  shopt -q dotglob || exit 1
  shopt -u dotglob
  GLOBIGNORE='b.log'
  shopt -q dotglob || exit 1
  exit 0
)

check_adv_snapshot_restore_vs_subshell_guard() (
  (
    shopt -u dotglob
    ( GLOBIGNORE='*.log'; shopt -s dotglob ) >/dev/null 2>&1
    if shopt -q dotglob || [[ -v GLOBIGNORE ]]; then exit 1; fi
  ) || exit 1
  (
    shopt -s dotglob
    ( GLOBIGNORE='*.log'; shopt -u dotglob ) >/dev/null 2>&1
    if ! shopt -q dotglob; then exit 1; fi
  ) || exit 1

  restore_wrap() {
    local had_dg=0
    local had_gi=0
    local saved_gi=''
    if shopt -q dotglob; then had_dg=1; fi
    if [[ -v GLOBIGNORE ]]; then had_gi=1; saved_gi="$GLOBIGNORE"; fi
    GLOBIGNORE='*.log'
    shopt -s dotglob
    if (( had_gi )); then GLOBIGNORE="$saved_gi"; else unset GLOBIGNORE; fi
    if (( had_dg )); then shopt -s dotglob; else shopt -u dotglob; fi
  }

  (
    shopt -u dotglob
    unset GLOBIGNORE
    restore_wrap
    if shopt -q dotglob || [[ -v GLOBIGNORE ]]; then exit 1; fi
  ) || exit 1
  (
    shopt -s dotglob
    GLOBIGNORE='orig.txt'
    restore_wrap
    if ! shopt -q dotglob || [[ "$GLOBIGNORE" != 'orig.txt' ]]; then exit 1; fi
  ) || exit 1
  exit 0
)

check_adv_pattern_order_not_candidate_order() (
  cd "$tmp/base" 2>/dev/null || exit 1
  GLOBIGNORE='*.log:.config'
  arr1=(*)
  GLOBIGNORE='.config:*.log'
  arr2=(*)
  [ "${#arr1[@]}" -eq 5 ] || exit 1
  [ "${#arr1[@]}" -eq "${#arr2[@]}" ] || exit 1
  for i in "${!arr1[@]}"; do
    [ "${arr1[$i]}" = "${arr2[$i]}" ] || exit 1
  done
  IFS=,
  j="${arr1[*]}"
  unset IFS
  [ "$j" = '.dotlog,.hidden,a.txt,c.md,subdir' ]
)

check_adv_non_star_globs_also_filtered() (
  cd "$tmp/base" 2>/dev/null || exit 1
  shopt -s nullglob
  GLOBIGNORE=''
  before=(?.log)
  [ "${#before[@]}" -eq 1 ] && [ "${before[0]}" = 'b.log' ] || exit 1
  GLOBIGNORE='b.log'
  a=(?.log)
  [ "${#a[@]}" -eq 0 ] || exit 1
  GLOBIGNORE='a.txt'
  b=([ac].*)
  [ "${#b[@]}" -eq 1 ] && [ "${b[0]}" = 'c.md' ] || exit 1
  shopt -u nullglob
  GLOBIGNORE='b.log'
  c=(?.log)
  [ "${#c[@]}" -eq 1 ] && [ "${c[0]}" = '?.log' ]
)

check_adv_slash_paths_full_string_match() (
  cd "$tmp/tree" 2>/dev/null || exit 1
  shopt -s nullglob globstar
  GLOBIGNORE='*.log'
  a=(*.log)
  b=(*/*.log)
  c=(**/*.log)
  [ "${#a[@]}" -eq 0 ] || exit 1
  [ "${#b[@]}" -eq 1 ] || exit 1
  [ "${b[0]}" = 'd1/x.log' ] || exit 1
  IFS=,
  jc="${c[*]}"
  unset IFS
  [ "${#c[@]}" -eq 2 ] && [ "$jc" = 'd1/sub/y.log,d1/x.log' ] || exit 1
  GLOBIGNORE='*/*.log'
  d=(*/*.log)
  [ "${#d[@]}" -eq 0 ] || exit 1
  GLOBIGNORE='**/*.log'
  e=(**/*.log)
  IFS=,
  je="${e[*]}"
  unset IFS
  [ "${#e[@]}" -eq 2 ] && [ "$je" = 'd1/sub/y.log,top.log' ]
)

check_adv_nullglob_and_existence_guard_recipe() (
  cd "$tmp/base" 2>/dev/null || exit 1
  GLOBIGNORE='*'
  shopt -u nullglob
  raw1=()
  for f in *; do raw1+=("$f"); done
  ok1=()
  for f in *; do
    [[ -e "$f" ]] || continue
    ok1+=("$f")
  done
  [ "${#raw1[@]}" -eq 1 ] && [ "${raw1[0]}" = '*' ] || exit 1
  [ "${#ok1[@]}" -eq 0 ] || exit 1
  shopt -s nullglob
  raw2=()
  for f in *; do raw2+=("$f"); done
  [ "${#raw2[@]}" -eq 0 ] || exit 1
  GLOBIGNORE='*.log'
  shopt -u dotglob
  files=(*)
  for f in "${files[@]}"; do [[ -e "$f" ]] || exit 1; done
  IFS=,
  jf="${files[*]}"
  unset IFS
  [ "${#files[@]}" -eq 3 ] && [ "$jf" = 'a.txt,c.md,subdir' ]
)

names=(
  adv_hidden_log_pattern_variants
  adv_gi_star_filters_dotstar_candidates
  adv_dotstar_pattern_restores_plain_star
  adv_manual_dotglob_off_keeps_filter
  adv_reassign_nonempty_reenables_dotglob
  adv_snapshot_restore_vs_subshell_guard
  adv_pattern_order_not_candidate_order
  adv_non_star_globs_also_filtered
  adv_slash_paths_full_string_match
  adv_nullglob_and_existence_guard_recipe
)
fns=(
  check_adv_hidden_log_pattern_variants
  check_adv_gi_star_filters_dotstar_candidates
  check_adv_dotstar_pattern_restores_plain_star
  check_adv_manual_dotglob_off_keeps_filter
  check_adv_reassign_nonempty_reenables_dotglob
  check_adv_snapshot_restore_vs_subshell_guard
  check_adv_pattern_order_not_candidate_order
  check_adv_non_star_globs_also_filtered
  check_adv_slash_paths_full_string_match
  check_adv_nullglob_and_existence_guard_recipe
)

all_ok=1
for i in "${!names[@]}"; do
  if "${fns[$i]}"; then
    printf '%s=true\n' "${names[$i]}"
  else
    printf '%s=false\n' "${names[$i]}"
    all_ok=0
  fi
done
if [ "$all_ok" -eq 1 ]; then exit 0; else exit 1; fi
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_hidden_log_pattern_variants=true
adv_gi_star_filters_dotstar_candidates=true
adv_dotstar_pattern_restores_plain_star=true
adv_manual_dotglob_off_keeps_filter=true
adv_reassign_nonempty_reenables_dotglob=true
adv_snapshot_restore_vs_subshell_guard=true
adv_pattern_order_not_candidate_order=true
adv_non_star_globs_also_filtered=true
adv_slash_paths_full_string_match=true
adv_nullglob_and_existence_guard_recipe=true
```

前三行把 GLOBIGNORE 对点开头条目的匹配能力与反向利用展示完整。`adv_hidden_log_pattern_variants=true` 在含 `b.log`、`.hidden.log`、`.dotlog`、`keep.txt` 四项的目录里连测三组模式：第一组赋 `'.*.log'`（首字符就是点的模式）时，只滤掉以点开头的 `.hidden.log`，普通 `b.log` 反而不被它忽略，结果精确剩 3 项 `'.dotlog,b.log,keep.txt'`；第二组只写精确文件名 `'.dotlog'`，就只把 `.dotlog` 拿掉，留下 `'.hidden.log,b.log,keep.txt'` 共 3 项；第三组并列写 `'.dotlog:.hidden.log'` 时把两个隐藏日志名字同时滤掉，剩下 `'b.log,keep.txt'` 2 项。这组对照把「按后缀匹配普通项」「按点开头模式匹配隐藏项」「按精确名字精确剔除」三种粒度彻底区分开了。`adv_gi_star_filters_dotstar_candidates=true` 验证当 GLOBIGNORE 为全星号 `'*'` 时，连显式点星号候选 `.*` 也会被过滤得干干净净：手动关掉 dotglob 并打开 `nullglob` 后，a=(*) 长度为 0，b=(.*) 长度同样为 0（因为 GLOBIGNORE 的 `*` 匹配点开头候选）；而关掉 `nullglob` 后执行 c=(.*) 得到长度为 1 的字面模式字符串 `'.*'`。也就是说当 GLOBIGNORE 为 `*` 时，无论你是用 `*` 还是 `.*` 去展开，结果都是零匹配，区别只在 nullglob 决定留不留字面模式。`adv_dotstar_pattern_restores_plain_star=true` 给出一个非常巧妙的反向用法：把 GLOBIGNORE 设为 `'.*'`（点加星号模式）——虽然非空赋值自动打开了 `dotglob`（`shopt -q dotglob` 返回 0 验证开关确实开着），但 `'.*'` 这个忽略模式把所有点开头的候选全部滤掉了，结果 arr=(*) 精确得到 4 项 `'a.txt,b.log,c.md,subdir'`，最终效果竟然和未设 GLOBIGNORE 时一模一样；同理只设 `'.config:.dotlog'` 两个模式，就只去掉这两个隐藏项而保留 `.hidden`，得到 5 项 `'.hidden,a.txt,b.log,c.md,subdir'`。这说明理解「候选先按 dotglob 展开、再用 GLOBIGNORE 过滤」的两阶段模型后，很多表面矛盾的结果都能一眼算出来。

第四到第六行研究 `dotglob` 开关的动态迁移与两种安全的现场恢复方式。`adv_manual_dotglob_off_keeps_filter=true` 验证了基础篇给出的实战配方的可行性：先 `shopt -u dotglob` 确保关闭，设 GLOBIGNORE 为 `'*.log'`（自动打开 dotglob），紧接着**再执行一次 `shopt -u dotglob` 手动关掉**：此时 `shopt -q dotglob` 返回 1（确实是关的），而变量里的 GLOBIGNORE 值依然精确等于 `'*.log'` 没有被清掉，arr=(*) 展开结果正好是 `'a.txt,c.md,subdir'` 三项——`b.log` 被 GLOBIGNORE 继续过滤，同时 `.config` 等隐藏文件因为 dotglob 已关而没有进入候选。也就是说 Bash 并不要求「GLOBIGNORE 非空期间 dotglob 必须一直开着」，它只是在你给 GLOBIGNORE 赋非空值的那一刻替你开一下，之后你完全有权利手动关掉它。`adv_reassign_nonempty_reenables_dotglob=true` 紧接着揭示「之后手动关掉」能维持到什么时候：非空赋值后手动关掉 dotglob，查询确认关闭后**赋一次空字符串** GLOBIGNORE，查询 dotglob 依然是关闭状态（再次证明空赋值绝不触碰 dotglob 开关）；但如果再给它赋一次非空字符串——哪怕赋的还是跟之前完全相同的 `'a.txt'`——`dotglob` 会立刻被重新打开（查询返回 0）！手动再关一次、改赋 `'b.log'` 也照样重新打开。这说明变量钩子是在「每次赋非空值」事件上触发的，而不是只在「空变非空」的跃迁时触发。`adv_snapshot_restore_vs_subshell_guard=true` 把恢复模板落成可复用代码并做了正反测试：函数 `restore_wrap` 进入时先记录 `had_dg`（通过 `shopt -q dotglob` 判断 0 或 1）和 `had_gi`、`saved_gi`（通过 `[[ -v GLOBIGNORE ]]` 判断变量是否存在并暂存值），执行一段临时改 GLOBIGNORE 与 dotglob 的操作后，**先**把 GLOBIGNORE 恢复原值或 unset，**最后**按 `had_dg` 决定执行 `shopt -s dotglob` 还是 `shopt -u dotglob`。脚本分别在「进入前 dotglob 关、GLOBIGNORE 未设」和「进入前 dotglob 开、GLOBIGNORE 原为 `orig.txt`」两种起始条件下运行恢复函数，结束后逐项核对 dotglob 开关与 GLOBIGNORE 状态都精确回到进入前的样子。同一行也验证了纯 `( ... )` 子 shell 包裹法在外层 dotglob 原本开或原本关时都能保持外层状态分毫不差——能放子 shell 里跑就优先用子 shell，必须在当前 shell 改环境时再用快照恢复模板。

第七与第八行证明 GLOBIGNORE 在通配引擎里的挂载位置。`adv_pattern_order_not_candidate_order=true` 先设 GLOBIGNORE 为 `'*.log:.config'`，再反过来设为 `'.config:*.log'` 分别展开 `arr1` 和 `arr2`：两次结果数组长度都是 5，逐个下标比较元素全部相等，逗号拼接都是 `'.dotlog,.hidden,a.txt,c.md,subdir'`。原因在于候选顺序完全由**原始候选通配展开**在 LC_ALL=C locale 下的字典序排序决定，GLOBIGNORE 只是在这个排好序的候选序列上做「保留或剔除」的过滤，并不会按你写模式的先后顺序去重排幸存元素。所以不要用 GLOBIGNORE 的模式顺序来企图控制输出列表排序。`adv_non_star_globs_also_filtered=true` 验证 GLOBIGNORE 不是只挂在星号 `*` 上的特殊判断，而是作用于整个 Bash 路径名展开过程：先开 `nullglob`、GLOBIGNORE 置空时单字符通配 `?.log` 能正常展开出唯一文件 `'b.log'`（确认前置条件成立），随后设 GLOBIGNORE 为 `'b.log'`，a=(?.log) 立刻变成 0 个元素；再设 GLOBIGNORE 为 `'a.txt'`，方括号字符类模式 b=([ac].*) 原本匹配 `a.txt` 和 `c.md`，过滤后精确只剩 `'c.md'` 一个元素；最后关掉 `nullglob` 并保持 GLOBIGNORE 滤掉 `b.log`，c=(?.log) 得到的唯一元素就是未展开的字面模式文本 `'?.log'`。这从实验上证明无论是 `*`、`?`、字符类 `[...]` 还是显式 `.*`，都要经过 GLOBIGNORE 这同一道过滤器。

第九行是进阶篇最重要的隐藏机制——**按整条候选路径串匹配且星号不跨斜杠**，实测纠正了大量脚本作者的默认预期。我们在目录树里准备了顶层的 `top.log`、一级子目录的 `d1/x.log`、二级子目录的 `d1/sub/y.log`（外加不过滤的 `d1/keep.txt`），开启 `nullglob` 和 `globstar` 后做三组对照，对应断言 `adv_slash_paths_full_string_match=true` 的实测结果如下。第一组设 GLOBIGNORE 为普通的 `'*.log'`：对顶层模式 a=(*.log) 结果长度为 0（`top.log` 被成功滤掉），但换成分层模式 b=(*/*.log) 时结果长度竟然是 **1** 且唯一元素就是 `'d1/x.log'`！同一个 `'*.log'` 忽略模式在 `**/*.log` 下也只交出 2 项 `d1/sub/y.log,d1/x.log` 一个没少——因为 `b` 和 `c` 数组里每个候选字符串都包含 `/` 斜杠（比如字符串 `d1/x.log`），而 GLOBIGNORE 模式里的 `*` 不能像普通通配跨目录那样跨越斜杠 `/`，所以不以斜杠开头的 `'*.log'` 只能匹配「整条候选串里没有斜杠」的纯文件名候选，一旦你的通配表达式生成了带目录前缀的候选路径，它就无法匹配了！第二组把 GLOBIGNORE 改成含一个斜杠的 `'*/*.log'`，此时再展开 d=(*/*.log)，候选 `d1/x.log` 恰好满足「一段目录名加斜杠再加 .log」，长度立刻变成 **0**，证明匹配的是完整候选字符串本身而不是 basename 文件名。第三组设 GLOBIGNORE 为 `'**/*.log'`（含双星号）再跑 e=(**/*.log)，得到长度 2 且逗号拼接精确为 `'d1/sub/y.log,top.log'`——被滤掉的只有 `d1/x.log`！原因是 `**` 写在 GLOBIGNORE 模式里并不会获得 `globstar` 选项赋予「跨任意层斜杠」的特殊待遇，它在这里退化成普通的星号只匹配一段非斜杠字符，因此只能滤掉恰好一层目录前缀的 `d1/x.log`，而对零层斜杠的 `top.log` 和两层斜杠的 `d1/sub/y.log` 都无能为力。这个行为在 Bash 5.3.20 与 Git Bash 5.2.26 上逐字节完全一致。实战启示非常明确：GLOBIGNORE 适合过滤当前目录下的固定模式名，**不适合**代替 `find` 或循环判断做跨目录树递归排除；处理多级目录文件时，老老实实先展开成数组，再用 `case` 或循环里的 `[[ ... ]]` 对路径各段做过滤最可控。顺着路径匹配讲到批量处理的落地安全，最后一组实验把防空匹配的最佳实践组合起来实测验收。`adv_nullglob_and_existence_guard_recipe=true` 回到全星号过滤 `GLOBIGNORE` 为 `'*'` 的最极端场景，分三层验证防线：第一层在 `nullglob` 关闭下跑**不加守卫**的原生循环 `for f in *`，把每次迭代值追加进数组 `raw1`，结果 `raw1` 长度精确为 1 且 `raw1[0]` 是字面星号 `'*'`——这就是线上脚本里出现「rm 找不到文件」或重定向生成星号文件的第一现场；第二层保持 `nullglob` 关闭但给循环体第一行加上存在性守卫 `[[ -e "$f" ]] || continue`，统计实际进入处理逻辑的文件数组 `ok1` 长度精确为 **0**——说明即使不开 `nullglob`，只要加上 `-e` 存在性判断，字面星号也会在入口处被干净拦掉（对普通未匹配通配同样有效）；第三层打开 `nullglob` 再跑不加守卫的原生循环，`raw2` 数组长度本身就是 **0**，从展开源头就不产生假元素。最后脚本还顺手验证了基础篇给出的「无隐藏文件干扰的日志过滤」组合：在 `nullglob` 开启且手动关掉 `dotglob` 的条件下设 GLOBIGNORE 为 `'*.log'`，执行 files=(*) 得到的 3 个元素拼接精确为 `'a.txt,c.md,subdir'`，并且循环断言每个元素都满足 `-e` 真实存在于文件系统——既没有隐藏文件混入，也没有 `.log` 文件漏进列表，更没有空匹配残留的字面模式，可以作为日常目录批处理脚本的稳妥起点模板。

## 注意事项与适用边界

- GLOBIGNORE 只作用于 Bash 自身的通配路径展开，对 `ls` 或 `find` 的目录遍历以及写死的显式文件名一概不起过滤作用；删除移动类批处理先只打印数组干跑确认。
- 递归通配 `globstar` 的 `**` 特殊语义不会自动带进 GLOBIGNORE 模式：GLOBIGNORE 按候选完整路径匹配且星号不跨 `/`，多级目录过滤优先用循环条件或 `find` 而不是堆砌 GLOBIGNORE 模式。
- 本文脚本在 Bash 5.3.20 与 Git Bash 5.2.26 双端复核一致；GLOBIGNORE 是 Bash 特有内建变量，zsh、fish 或 POSIX sh 没有同名语义，跨 shell 脚本不要照搬联动规则。
- 开启 `nullglob` 后未匹配的通配表达式会展开为空（比如 `*.bak` 无匹配时变成零个参数）：把它传给 `cp`、`mv` 这类要求固定最少参数个数的命令前要检查数组长度，避免命令因参数不足报错。

