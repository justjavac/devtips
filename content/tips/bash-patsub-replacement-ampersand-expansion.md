---
title: Bash patsub_replacement：& 展开与退出码陷阱
slug: bash-patsub-replacement-ampersand-expansion
summary: patsub_replacement 控制替换串中 & 反向引用，shopt -p 关闭态返回码为 1。
category: bash-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-08-25'
publishedAt: '2026-08-25'
tags:
- bash
- shell
- parameter-expansion
- shopt
---

本文实测 Bash 参数替换中的 patsub_replacement 开关如何控制替换串里 & 与 \& 的含义，并揭示 shopt -q、shopt -p 返回码差异以及 set -e 下保存选项状态静默中止脚本的根因。

Bash 的 ${var/pattern/replacement} 参数替换每天都在用，但很多人没注意到：从 Bash 5.2 引入 patsub_replacement 选项起，替换字符串里的字符 `&` 不再永远是一个普通字符。在本机 Bash 5.3.20（Cygwin 环境，也是 runner 实际执行端）以及复核端 Git Bash 5.2.26（MSYS）上，这个选项默认就是开启状态，shopt -q 查询返回码为 0。开启时，替换部分里的 & 相当于正则替换里的「整个匹配文本引用」占位符：把字符串 `abc-abc` 里的 `abc` 替换成 `<&>`，结果不是字面把模式改个符号，而是把匹配到的 abc 回填进尖括号得到 `<abc>-abc`。用双斜杠做全局替换时，每一处匹配各自展开自己的 `&`，得到 `<abc>-<abc>`。一旦用 shopt -u 把选项关掉，& 立刻退化为普通字符，同样两个表达式分别变成 `<&>-abc` 和 `<&>-<&>`。更隐蔽的是这个规则对直接写在展开式里的字面替换串和从变量间接传进来的替换串都生效，但含反斜杠的 `\&` 在两条路径、两种开关状态下的表现并不完全对称——变量里的反斜杠在开启时作为转义符被消耗掉，关闭时却连同 & 一起原样保留。

如果只在交互终端敲几句替换，这个开关也许只是「& 会不会展开」的小差异；但一旦进入非交互脚本，shopt 查询与状态保存命令的返回码语义就会带来真实的生产事故。本文用实测把三个 shopt 子模式拆开对照：执行开启或关闭动作的 shopt -s、shopt -u 本身只要执行成功返回码就是 0，所以刚执行完 shopt -u 立刻看 $? 会误读到 0，那并不是选项当前状态；安静查询的 shopt -q 不输出任何文字，用返回码 0 表示开启、1 表示关闭；而用来打印可恢复命令的 shopt -p 最容易被误解——它虽然打印出了 shopt -u patsub_replacement 这串完全合法的命令文本，但返回码同样是 1，与 shopt -q 一样反映「选项当前是关闭状态」而不是「打印动作是否成功」。

返回码为 1 本身不致命，致命的是它撞上 set -e 严格模式下的命令替换赋值。工程里最常见的「先保存旧配置、改完再恢复」写法 saved=$(shopt -p 某选项)，在选项关闭且脚本开启 set -e 时，会无声无息地死在这一行：子 shell 命令替换以状态 1 结束，整条简单赋值语句的退出码变成 1，set -e 直接终止非交互子 shell，后面的 printf 或恢复代码根本执行不到，标准错误里甚至连一句报错提示都没有（实测输出为空、返回码为 1、stderr 长度为零）。改成 saved=$(shopt -p ... || :) 让命令替换内部列表以冒号空命令返回 0，或者干脆用 if shopt -q ... 条件分支（if 条件天然豁免 set -e），就能安全拿到状态并继续执行。本文所有断言都在 Bash 5.3.20 与 Git Bash 5.2.26 双端各跑多轮，结果逐字节一致。另外再提醒一个替换结果引用的坑：参数展开得到的 * 在未加双引号放在数组或命令参数位置时还会继续触发文件名通配展开，把星号变成当前目录里的真实文件名；外层测试脚本因此始终保持 set +e、所有改选项测试包在子 shell 里，含反斜杠期望值一律用 Bash 单引号精确比较。

## 操作与核心参数

下面这段核心 Bash 代码可在 Git Bash 5.2.26 MSYS 和 Bash 5.3.20 Cygwin 下直接保存为 .sh 运行。外层先执行 set +e 并设置 LC_ALL=C 保证排序与匹配环境稳定，用 mktemp -d 建临时目录并通过 trap 在退出时清理，所有修改 shopt 开关的测试都放在子 shell 里完成，绝不影响父 shell 的选项状态。

脚本依次打印 ON 态与 OFF 态下字面 `<&>` 和转义变量替换的精确字符串、关闭态下 shopt -q 与 shopt -p 的真实返回码与输出文本、set -e 下不加兜底和加 || : 兜底的子 shell 退出码对比，最后在只含一个已知文件 only_file_77.txt 的临时子目录里对照未加引号与加双引号的通配展开结果。输出固定为 6 行文本，两端逐字节一致且 stderr 为空。

```bash
set +e
export LC_ALL=C
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
s='abc-abc'
(
  shopt -s patsub_replacement
  a="${s/abc/<&>}"
  b="${s//abc/<&>}"
  rep_esc='x\&y'
  e="${s/abc/$rep_esc}"
  printf 'on_results=%s|%s|%s\n' "$a" "$b" "$e"
)
(
  shopt -u patsub_replacement
  a="${s/abc/<&>}"
  rep_esc='x\&y'
  e="${s/abc/$rep_esc}"
  printf 'off_results=%s|%s\n' "$a" "$e"
  shopt -q patsub_replacement
  printf 'off_q_rc=%s\n' "$?"
)
po=$( ( shopt -s patsub_replacement; shopt -p patsub_replacement ) )
printf 'on_p_out=%s\n' "$po"
raw_out=$( ( set -e; shopt -u patsub_replacement; x=$(shopt -p patsub_replacement); printf 'REACHED' ) 2>/dev/null )
raw_rc=$?
safe_out=$( ( set -e; shopt -u patsub_replacement; x=$(shopt -p patsub_replacement || :); printf '%s' "$x" ) 2>/dev/null )
safe_rc=$?
printf 'set_e_raw_rc=%s safe_rc=%s safe_x=%s\n' "$raw_rc" "$safe_rc" "$safe_out"
mkdir -p "$tmp/only_one"
: > "$tmp/only_one/only_file_77.txt"
(
  cd "$tmp/only_one" || exit 1
  src='abc'
  unq=( ${src/abc/*} )
  q=( "${src/abc/*}" )
  printf 'glob_unquoted=%s quoted=%s\n' "${unq[0]}" "${q[0]}"
)
```

| 实测结果与边界说明 | 规则与默认值 | 实测结果与边界说明 |
|---|---|---|
| `shopt` 选项 `patsub_replacement` | 控制参数替换替换串里的 `&` 反向引用，本机默认开启 | 开启时未转义 `&` 展开为匹配到的原文本；关闭时退化为普通字面字符 `&` |
| 字面替换串 `"${s/abc/<&>}"` | 单斜杠 `/` 只替换第一个匹配项，双斜杠 `//` 全部替换 | `abc-abc` 在 ON 下得 `<abc>-abc` 与 `<abc>-<abc>`，OFF 下得 `<&>-abc` |
| 变量间接传入替换串模板 `$rep` 的方式 | 变量先展开成替换模板，再按开关规则扫描其中的 `&` | `lit_amp` 变量为 `x&y` 时 ON 得 `xabcy-abc`、OFF 得 `x&y-abc` |
| 变量中保护符号的转义写法在不同开关下的行为对照 | `shopt -s` 时反斜杠作转义符消费掉保护 `&`；`shopt -u` 时变量路径原样保留 | `rep_esc` 为 `x\&y` 时 ON 得 `x&y-abc`（无反斜杠），OFF 得 `x\&y-abc`（含 1 个反斜杠） |
| 搜索模式参数中的 glob 通配匹配规则 | 支持 `*`、`[0-9]` 等 glob 模式，`&` 回填整段实际匹配文本 | `foo123bar` 用模式 `*123` 替换为 `<&>` 精确得到 `<foo123>bar` |
| `shopt -q` 安静查询的退出返回码规则 | 不打印任何文本内容，仅用退出码数值表达开关状态 | 开启时返回码 `0`；关闭时返回码 `1`；不要把设置命令自身的 `$?` 当查询结果 |
| `shopt -p` 打印可恢复命令及其返回码 | 输出 `shopt -s ...` 或 `shopt -u ...` 命令文本 | 开启时输出文本且返回码 `0`；关闭时输出恢复命令但返回码也是 `1` |
| 替换结果放在命令参数位置或数组元素里不加双引号 | 展开后还会继续经历 IFS 分词与路径名通配展开 | `${src/abc/*}` 不加双引号时 `*` 会匹配当前目录文件名；加双引号则保留字面 `*` |

## 批量模板改写脚本中的选项隔离与安全保存场景

假设你在维护一个用 Bash 写的配置模板批量改写工具：要把一堆形如 server_name=web01 或 run.log 的配置片段改写成带标记的新格式，同时又要兼容团队里不同机器上的 Bash 版本。有些机器管理员在系统级 Bash 配置里关掉过 patsub_replacement，有些默认开着；改写模板里又经常既要引用「原匹配文本」拼出新标记，又要保留一个真正的字面 & 符号（比如拼接 shell 后台运算符或 URL 查询串分隔符）。如果脚本假设选项一定开着就直接写 &，在关闭态机器上所有模板里的 & 都会原样漏出来，生成一堆坏配置；反过来如果模板本意是要字面 & 却没写转义，在开启态机器上 & 又会被悄悄替换成匹配原文。

最稳妥的第一层防线是「作用域隔离优先于手动保存恢复」。外层批处理脚本保持 set +e（除非某个明确的小代码块确实需要严格模式，也只放在独立子 shell 里开 set -e），每段依赖特定 patsub_replacement 行为的替换逻辑都包进独立的子 shell 圆括号里：在子 shell 开头显式写 shopt -s patsub_replacement 或 shopt -u patsub_replacement，而不是去猜外层当前是什么状态；子 shell 一退出，里面改过的 shopt 设置自动失效，父 shell 的选项保持进入子 shell 前的原样。本文 basic 与 adv 脚本验证了经过多个开、关子 shell 后，父 shell 执行 shopt -q 的返回码仍精确等于初始值且输出为空。这比在每个分支末尾手写恢复命令可靠得多——即使子 shell 中途 return 或出错退出，父 shell 环境也不会被污染。只有当某段逻辑必须在同一个 shell 作用域内临时改选项时，才进入手动保存恢复流程。

第二层防线是正确处理 shopt 返回码。千万不要写「执行 shopt -u 后立刻看 $? 判断当前是不是关着」——shopt -u 只是执行关闭动作，成功执行返回的是 0，跟选项现在处于 off 状态毫无关系。判断当前状态请用 shopt -q：想要布尔分支就用 if shopt -q patsub_replacement; then ... else ... fi，这个写法在 set -e 下也完全安全，因为 Bash 明确规定 if 条件语句的退出状态不受 set -e 中止规则约束（脚本实测在选项关闭时走 else 分支、开启时走 then 分支，后续语句正常执行且返回码为 0）。确实需要保存 shopt -p 输出的恢复命令文本时，必须加 || : 兜底，例如写成 saved=$(shopt -p patsub_replacement || :)，它保证即使原选项是关闭态，命令替换整体返回码仍为 0，同时 saved 变量里拿到的仍是精确的恢复命令字符串（命令替换会自动剥掉末尾换行）。随后恢复时只对这份来自内建 shopt 自身的固定格式输出做 eval "$saved"——eval 的对象只能是内建自己生成的可信命令，绝不要把用户输入或外部文件内容塞进 eval。脚本进阶部分分别实测了初始开启恢复回 ON 和初始关闭恢复回 OFF 两条路径，子 shell 退出码均为 0 且恢复后 shopt -q 状态精确回到初始状态。

第三层防线是给替换结果加上正确的引号，并根据是否引用匹配原文选择单引号变量。如果替换模板里想用匹配原文，推荐先把模板用 Bash 单引号赋值给变量，例如给 `rep` 赋值 `'<&>'`、给 `lit` 赋值 `'x&y'`，再用双引号包整个参数展开 `"${src/pat/$rep}"` 来取值：单引号赋值保证变量里存的每个字符（包括 & 或反斜杠）完全由你字面控制，不受赋值阶段双引号转义的干扰；外层展开加双引号则保证替换完成后产出的字符串原样成为一个参数，不会因为里面有星号或空格被再次拆词或拿去匹配磁盘文件名。实测里把 abc 替换成 * 时，加双引号的数组元素永远是单个字符 *；不加双引号在只放了一个文件的目录里会变成那个文件名，换到放两个文件的目录里又会裂变成两个文件名——同一个脚本在不同目录跑结果完全不一样，这在自动化工具里是绝对不可接受的漂移。判断「该不该加双引号」时可以记一条简单纪律：生成文本内容时默认永远加双引号，只有明确想让 Bash 做分词或通配展开时才刻意省略。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
#!/usr/bin/env bash
set +e
export LC_ALL=C

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

init_q_out=$(shopt -q patsub_replacement)
init_q_rc=$?
s='abc-abc'

(
  shopt -u patsub_replacement
  shopt -q patsub_replacement >/dev/null 2>&1
  exit 0
)
after_sub_q_out=$(shopt -q patsub_replacement)
after_sub_q_rc=$?
if [ "$init_q_rc" -eq 0 ] && [ "$after_sub_q_rc" -eq "$init_q_rc" ] && [ -z "$init_q_out" ] && [ -z "$after_sub_q_out" ]; then
  v1=1
else
  v1=0
fi

v2=$( (
  shopt -s patsub_replacement
  got="${s/abc/<&>}"
  if [ "$got" = '<abc>-abc' ]; then printf '1'; else printf '0'; fi
) )

v3=$( (
  shopt -s patsub_replacement
  got="${s//abc/<&>}"
  if [ "$got" = '<abc>-<abc>' ]; then printf '1'; else printf '0'; fi
) )

v4=$( (
  shopt -u patsub_replacement
  g1="${s/abc/<&>}"
  g2="${s//abc/<&>}"
  if [ "$g1" = '<&>-abc' ] && [ "$g2" = '<&>-<&>' ]; then printf '1'; else printf '0'; fi
) )

v5=$( (
  shopt -s patsub_replacement
  rep_plain='<&>'
  lit_amp='x&y'
  g1="${s/abc/$rep_plain}"
  g2="${s/abc/$lit_amp}"
  if [ "$g1" = '<abc>-abc' ] && [ "$g2" = 'xabcy-abc' ]; then printf '1'; else printf '0'; fi
) )

v6=$( (
  shopt -s patsub_replacement
  rep_esc='x\&y'
  got="${s/abc/$rep_esc}"
  if [ "$got" = 'x&y-abc' ]; then printf '1'; else printf '0'; fi
) )

v7=$( (
  shopt -u patsub_replacement
  lit_amp='x&y'
  rep_esc='x\&y'
  g1="${s/abc/$lit_amp}"
  g2="${s/abc/$rep_esc}"
  if [ "$g1" = 'x&y-abc' ] && [ "$g2" = 'x\&y-abc' ]; then printf '1'; else printf '0'; fi
) )

v8=$( (
  shopt -s patsub_replacement
  qo1=$(shopt -q patsub_replacement); qr1=$?
  po1=$(shopt -p patsub_replacement); pr1=$?
  shopt -u patsub_replacement
  qo0=$(shopt -q patsub_replacement); qr0=$?
  po0=$(shopt -p patsub_replacement); pr0=$?
  if [ "$qr1" -eq 0 ] && [ -z "$qo1" ] && [ "$pr1" -eq 0 ] && [ "$po1" = 'shopt -s patsub_replacement' ] \
     && [ "$qr0" -eq 1 ] && [ -z "$qo0" ] && [ "$pr0" -eq 1 ] && [ "$po0" = 'shopt -u patsub_replacement' ]; then
    printf '1'
  else
    printf '0'
  fi
) )

raw_out=$( ( set -e; shopt -u patsub_replacement; x=$(shopt -p patsub_replacement); printf 'REACHED_AFTER' ) 2>"$tmp/raw_err.txt" )
raw_rc=$?
safe_out=$( ( set -e; shopt -u patsub_replacement; x=$(shopt -p patsub_replacement || :); printf 'REACHED_AFTER_OK|x=%s' "$x" ) 2>"$tmp/safe_err.txt" )
safe_rc=$?
if [ -z "$raw_out" ] && [ "$raw_rc" -eq 1 ] && [ ! -s "$tmp/raw_err.txt" ] \
   && [ "$safe_out" = 'REACHED_AFTER_OK|x=shopt -u patsub_replacement' ] && [ "$safe_rc" -eq 0 ] && [ ! -s "$tmp/safe_err.txt" ]; then
  v9=1
else
  v9=0
fi

mkdir -p "$tmp/only_one_dir"
: > "$tmp/only_one_dir/only_file_77.txt"
v10=$( (
  cd "$tmp/only_one_dir" || exit 9
  src='abc'
  unq_words=( ${src/abc/*} )
  q_words=( "${src/abc/*}" )
  if [ "${#unq_words[@]}" -eq 1 ] && [ "${unq_words[0]}" = 'only_file_77.txt' ] \
     && [ "${#q_words[@]}" -eq 1 ] && [ "${q_words[0]}" = '*' ]; then
    printf '1'
  else
    printf '0'
  fi
) )

keys=(outer_option_state_isolated_default_on on_lit_single_match_expand on_lit_global_match_expand off_lit_amp_literal_kept var_plain_amp_on_expands var_escape_amp_on_strips_bs var_escape_amp_off_keeps_bs shopt_q_and_p_rc_semantics_ok set_e_shopt_p_needs_fallback_ok unquoted_vs_quoted_glob_result_ok)
vals=("$v1" "$v2" "$v3" "$v4" "$v5" "$v6" "$v7" "$v8" "$v9" "$v10")
all_ok=1
for v in "${vals[@]}"; do
  if [ "$v" != '1' ]; then all_ok=0; fi
done
if [ "$all_ok" -ne 1 ] || [ "${#keys[@]}" -ne 10 ]; then
  exit 1
fi
for k in "${keys[@]}"; do
  printf '%s=true\n' "$k"
done
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
outer_option_state_isolated_default_on=true
on_lit_single_match_expand=true
on_lit_global_match_expand=true
off_lit_amp_literal_kept=true
var_plain_amp_on_expands=true
var_escape_amp_on_strips_bs=true
var_escape_amp_off_keeps_bs=true
shopt_q_and_p_rc_semantics_ok=true
set_e_shopt_p_needs_fallback_ok=true
unquoted_vs_quoted_glob_result_ok=true
```

![Bash patsub_replacement：& 展开与退出码陷阱 终端实测输出截图](/images/bash-patsub-replacement-ampersand-expansion-output.png)

basic 脚本外层统一开启 set +e 并导出 LC_ALL=C，用 mktemp -d 创建专属临时目录并以 trap 清理；所有改开关的测试都放进子 shell 或命令替换子 shell 中运行，每个断言块只向变量写回字符 1 或 0，全部 10 项都为 1 时才统一打印 10 行 key=true，因此正常执行时退出码为 0 且 stderr 严格为空。第 1 行 `outer_option_state_isolated_default_on=true` 先确认两件事：本机初始 `shopt -q patsub_replacement` 返回码为 0（默认开启）且标准输出为空字符串；在子 shell 里执行 `shopt -u patsub_replacement` 并退出后，父 shell 再查返回码仍等于初始值 0、输出仍为空——子 shell 对选项的修改完全没有外溢到父 shell。这条基线也让后续所有测试都不会互相串状态。

第 2、3、4 三行 `on_lit_single_match_expand=true`、`on_lit_global_match_expand=true` 与 `off_lit_amp_literal_kept=true` 是开关翻转最直接的四格对照。固定测试串 `s` 为 `'abc-abc'`，替换模板写 `<&>`。在 `shopt -s` 开启态下，单斜杠单次替换 `"${s/abc/<&>}"` 精确等于 `'<abc>-abc'`：第一个 `abc` 被替换成 `<` 加匹配文本 `abc` 再加 `>` 组成的 `<abc>`，后面没参与匹配的部分 `-abc` 原封不动保留。双斜杠全局替换 `"${s//abc/<&>}"` 则精确等于 `'<abc>-<abc>'`，两处 `abc` 各自的 `&` 都分别展开成它自己匹配到的那段文本。切到 `shopt -u` 关闭态后，`&` 不再被当作匹配引用占位符：单次替换结果变成 `'<&>-abc'`，全局替换结果变成 `'<&>-<&>'`，所有 `&` 都作为普通字面字符原样留在字符串里。这里期望值全部用 Bash 单引号包裹比较，`<`、`>`、`&` 在单引号里不做任何 shell 展开，所见即所得。

第 5、6、7 三行 `var_plain_amp_on_expands=true`、`var_escape_amp_on_strips_bs=true` 和 `var_escape_amp_off_keeps_bs=true` 验证「替换模板通过变量间接传入」时的精确字符串矩阵。两个单引号赋值的变量分别是普通含 `&` 变量 `'x&y'` 和带一个反斜杠的变量 `'x\&y'`，另有普通 `<&>` 变量作对照。在 ON 态下，`rep_plain`（内容 `<&>`）展开结果精确为 `'<abc>-abc'`，证明变量间接传进来的 `&` 与直接写在展开式字面里的 `&` 走的是同一套替换后处理；变量 `'x&y'` 展开结果精确为 `'xabcy-abc'`——`x` 和 `y` 是模板里 `&` 前后的普通字符，中间那个 `&` 位置被实际匹配文本 `abc` 顶替后三者紧邻拼成 `xabcy`，未匹配尾部 `-abc` 照旧保留。而变量 `'x\&y'` 在 ON 态下展开精确得到 `'x&y-abc'`：反斜杠被当成转义符用来保护后面的 `&`，本身在输出中被消耗掉了，所以结果是字面 `x&y` 既没变成 `xabcy` 也不含反斜杠。

紧接着第 7 行同时覆盖了 OFF 态的变量结果：同一个 `'x&y'` 变量在 OFF 下得到 `'x&y-abc'`（`&` 原样保留），而带反斜杠的 `'x\&y'` 变量在 OFF 下精确得到 `'x\&y-abc'`。最后一项是用单引号期望字面量精确比对成功的——在 Bash 单引号里反斜杠没有任何转义功能，一个 `\` 就是一个真实的反斜杠字符；而双引号里写含反斜杠期望值容易在双引号引用规则与替换转义规则叠加时数错反斜杠个数，所以全文涉及反斜杠期望值的断言统一采用单引号。对比第 6、7 两行就能看出核心结论：变量间接传入的 `\&` 在 ON 时消耗反斜杠保护 `&`，在 OFF 时则把 `\&` 连反斜杠一起原样保留。

第 8 行 `shopt_q_and_p_rc_semantics_ok=true` 把 `shopt -q` 与 `shopt -p` 的输出文本和返回码分开采集核对。在同一个子 shell 里先开 ON 再关 OFF，每个状态都分别保存 `shopt -q` 的输出和它的 `$?`、`shopt -p` 的输出和它的 `$?`：ON 时 `shopt -q` 返回码精确为 0 且输出为空，`shopt -p` 输出精确为 `'shopt -s patsub_replacement'` 且返回码为 0；OFF 时 `shopt -q` 返回码精确为 1 且输出为空，`shopt -p` 虽然照常打印出了完全合法的恢复命令 `'shopt -u patsub_replacement'`，但它的返回码同样是 1。脚本在每条命令后立刻把 `$?` 存进独立变量再下断言，避免中间穿插其他语句把 `$?` 覆盖掉。

第 9 行 `set_e_shopt_p_needs_fallback_ok=true` 是整篇的招牌实证。两个内层子 shell 都单独开启 `set -e` 并关闭 `patsub_replacement`，stderr 分别重定向到临时目录文件里以便断言无报错噪音。不安全写法执行赋值语句 x=$(shopt -p patsub_replacement) 后再 printf 标记：实测标记字符串根本没输出（捕获输出为空串），子 shell 退出码精确为 1（非零），stderr 文件大小为 0——死得无声无息，没有任何错误信息提示你死因是 `shopt -p` 的返回码。安全写法改成执行赋值语句 x=$(shopt -p patsub_replacement || :) 之后：冒号内建在 `shopt -p` 返回 1 时执行并返回 0，整个命令替换列表的最终状态变成 0，简单赋值退出码随之变为 0，不触发 `set -e`；后续 printf 正常执行，捕获输出精确等于以 `REACHED_AFTER_OK` 开头、接竖线再接 `x` 等于 `'shopt -u patsub_replacement'` 的那一整串固定文本（`x` 变量内容精确是 `'shopt -u patsub_replacement'`，不含末尾换行），子 shell 退出码精确为 0 且 stderr 文件为空。

第 10 行 `unquoted_vs_quoted_glob_result_ok=true` 演示替换结果中星号的路径名展开风险。脚本在临时目录下建一个只包含已知空文件 `only_file_77.txt` 的子目录，并在子 shell 里 `cd` 进去（不污染外层工作目录）。固定 `src` 为 `'abc'`，把它替换成 `*`：不加双引号把 `${src/abc/*}` 放进 `unq_words` 数组赋值括号里，数组长度精确为 1 但第 0 个元素值精确是 `'only_file_77.txt'`——替换本身产出的 `*` 在数组词未引用展开后又经历了文件名通配展开，被当前目录里唯一的真实文件名顶替了。对照组加双引号写成 `"${src/abc/*}"` 放进 `q_words` 数组括号里，数组长度同样精确为 1，但元素值精确是星号字符本身 `'*'`。同一个表达式只因少了一对双引号，产出就从字面星号变成了磁盘上的文件名。

## 常见报错与排查对照

下表整理 `patsub_replacement` 开关、`&` 与 `\&` 转义、`shopt` 返回码以及参数展开后引号使用中常见的现象与排错方法，供编写或审查 Bash 脚本时直接对照。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `set -e` 脚本在保存 shopt 行静默退出 | 关闭态下 `shopt -p` 返回码为 1，命令替换赋值整体返回非零触发中止 | 在命令替换内追加或分支执行冒号空命令兜底，或改用条件判断记录状态并用子 shell 隔离 |
| 刚 `shopt -u` 后看 `$?` 误判状态 | `$?` 读到的是关闭动作命令本身的成功返回码 0，不是选项状态 | 另起一条 `shopt -q` 读它的返回码（0 开 1 关），或检查 `shopt -p` 文本 |
| 关闭态下模板里的 `&` 没展开 | `patsub_replacement` 被关闭，`&` 只当普通字符处理 | 在子 shell 内显式 `shopt -s patsub_replacement` 后再做替换 |
| ON 态下想保留字面 `&` 却被替换 | 替换串中裸 `&` 默认被展开成匹配到的原文本 | 改用带反斜杠转义的 `\&` 写法，注意区分字面写法与变量传入路径 |
| OFF 态变量替换多出意外反斜杠 | 变量里的 `\&` 在关闭态不被当转义消耗，原样保留 | OFF 态下直接传不含反斜杠的字面 `&` 变量，或预先在变量值里去掉反斜杠 |
| 替换结果是 `*` 却得到文件名列表 | 参数展开未加双引号，替换产物继续经历路径名通配展开 | 统一写 `"${var/pat/rep}"` 加双引号，或放在纯赋值等号右侧使用 |
| 替换结果中含空格导致被拆成多个参数 | 未加引号的展开结果触发 IFS 单词拆分 | 用双引号包住整个参数展开，或利用数组元素分别传值 |
| 跨目录运行替换脚本时结果互不一致 | 未加引号的 `*` 随当前工作目录里的文件列表变化而展开 | 结果当文本用时强制加双引号；确需通配匹配时固定 `cd` 到受控目录 |

## 转义双反斜杠矩阵、通配捕获与非重叠替换进阶

进阶脚本深入替换模板的边界组合：对比字面 `\&` 与变量 `\&` 在双引号展开式中的差异、变量里两个连续反斜杠在 ON 与 OFF 下的不同去向；验证 pattern 含 `*` 或字符组 `[0-9]` 时 `&` 回填整段匹配文本与非重叠匹配行为；并在 `set -e` 下测试 `if shopt -q` 分支、`eval` 双向恢复以及两个已知文件目录和空格模板下的分词与通配对照。

```bash
#!/usr/bin/env bash
set +e
export LC_ALL=C

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
s='abc-abc'

v1=$( (
  shopt -s patsub_replacement
  lit_esc="${s/abc/\&}"
  esc_val='\&'
  via_esc_var="${s/abc/$esc_val}"
  shopt -u patsub_replacement
  lit_esc_off="${s/abc/\&}"
  via_esc_var_off="${s/abc/$esc_val}"
  if [ "$lit_esc" = '&-abc' ] && [ "$via_esc_var" = '&-abc' ] \
     && [ "$lit_esc_off" = '&-abc' ] && [ "$via_esc_var_off" = '\&-abc' ]; then
    printf '1'
  else
    printf '0'
  fi
) )

v2=$( (
  shopt -s patsub_replacement
  rep_2bs='x\\&y'
  on_got="${s/abc/$rep_2bs}"
  shopt -u patsub_replacement
  off_got="${s/abc/$rep_2bs}"
  if [ "$on_got" = 'x\abcy-abc' ] && [ "$off_got" = 'x\\&y-abc' ]; then printf '1'; else printf '0'; fi
) )

v3=$( (
  shopt -s patsub_replacement
  s2='foo123bar'
  kv='timeout=30'
  g1="${s2/*123/<&>}"
  k1="${kv/=/<&>}"
  if [ "$g1" = '<foo123>bar' ] && [ "$k1" = 'timeout<=>30' ]; then printf '1'; else printf '0'; fi
) )

v4=$( (
  shopt -s patsub_replacement
  v='v12x34'
  gg='aaaa'
  v1_out="${v//[0-9]/[&]}"
  gg_out="${gg//aa/[&]}"
  if [ "$v1_out" = 'v[1][2]x[3][4]' ] && [ "$gg_out" = '[aa][aa]' ]; then printf '1'; else printf '0'; fi
) )

v5=$( (
  shopt -s patsub_replacement
  w1='run.log'
  on_o1="${w1/.log/<&_BACKUP>}"
  on_o2="${w1/run/<&>}"
  shopt -u patsub_replacement
  off_o1="${w1/.log/<&_BACKUP>}"
  if [ "$on_o1" = 'run<.log_BACKUP>' ] && [ "$on_o2" = '<run>.log' ] && [ "$off_o1" = 'run<&_BACKUP>' ]; then printf '1'; else printf '0'; fi
) )

if_off=$( ( set -e; shopt -u patsub_replacement; if shopt -q patsub_replacement; then opt_was_on=1; else opt_was_on=0; fi; printf 'IF_OK|on=%s' "$opt_was_on" ) 2>"$tmp/if_off_err.txt" )
if_off_rc=$?
if_on=$( ( set -e; shopt -s patsub_replacement; if shopt -q patsub_replacement; then opt_was_on=1; else opt_was_on=0; fi; printf 'IF_OK|on=%s' "$opt_was_on" ) 2>"$tmp/if_on_err.txt" )
if_on_rc=$?
if [ "$if_off_rc" -eq 0 ] && [ "$if_off" = 'IF_OK|on=0' ] && [ ! -s "$tmp/if_off_err.txt" ] \
   && [ "$if_on_rc" -eq 0 ] && [ "$if_on" = 'IF_OK|on=1' ] && [ ! -s "$tmp/if_on_err.txt" ]; then
  v6=1
else
  v6=0
fi

ev_on=$( ( set -e; shopt -s patsub_replacement; saved=$(shopt -p patsub_replacement || :); shopt -u patsub_replacement; eval "$saved"; st=off; shopt -q patsub_replacement && st=on; printf 'EVAL_OK|%s' "$st" ) 2>"$tmp/ev_on_err.txt" )
ev_on_rc=$?
ev_off=$( ( set -e; shopt -u patsub_replacement; saved=$(shopt -p patsub_replacement || :); shopt -s patsub_replacement; eval "$saved"; st=on; shopt -q patsub_replacement || st=off; printf 'EVAL_OFF|%s' "$st" ) 2>"$tmp/ev_off_err.txt" )
ev_off_rc=$?
if [ "$ev_on_rc" -eq 0 ] && [ "$ev_on" = 'EVAL_OK|on' ] && [ ! -s "$tmp/ev_on_err.txt" ] \
   && [ "$ev_off_rc" -eq 0 ] && [ "$ev_off" = 'EVAL_OFF|off' ] && [ ! -s "$tmp/ev_off_err.txt" ]; then
  v7=1
else
  v7=0
fi

mkdir -p "$tmp/two_dir"
: > "$tmp/two_dir/alpha_1.txt"
: > "$tmp/two_dir/beta_2.txt"
v8=$( (
  cd "$tmp/two_dir" || exit 9
  src='abc'
  unq=( ${src/abc/*} )
  q=( "${src/abc/*}" )
  if [ "${#unq[@]}" -eq 2 ] && [ "${unq[0]}" = 'alpha_1.txt' ] && [ "${unq[1]}" = 'beta_2.txt' ] \
     && [ "${#q[@]}" -eq 1 ] && [ "${q[0]}" = '*' ]; then
    printf '1'
  else
    printf '0'
  fi
) )

v9=$( (
  cd "$tmp/two_dir" || exit 9
  src='abc'
  rep_space='x y'
  star_assign=${src/abc/*}
  ws_assign=${s/abc/$rep_space}
  star_args=( ${src/abc/*} )
  cmd_args=( ${s/abc/$rep_space} )
  if [ "$star_assign" = '*' ] && [ "$ws_assign" = 'x y-abc' ] \
     && [ "${#star_args[@]}" -eq 2 ] && [ "${#cmd_args[@]}" -eq 2 ] && [ "${cmd_args[0]}" = 'x' ] && [ "${cmd_args[1]}" = 'y-abc' ]; then
    printf '1'
  else
    printf '0'
  fi
) )

v10=$( (
  before_out=$(shopt -q patsub_replacement); before_rc=$?
  ( shopt -u patsub_replacement; inner_q1=0; shopt -q patsub_replacement || inner_q1=$?; [ "$inner_q1" -eq 1 ] ) || exit 0
  ( shopt -s patsub_replacement; shopt -q patsub_replacement ) || exit 0
  after_out=$(shopt -q patsub_replacement); after_rc=$?
  if [ "$before_rc" -eq 0 ] && [ "$after_rc" -eq "$before_rc" ] && [ -z "$before_out" ] && [ -z "$after_out" ]; then
    printf '1'
  else
    printf '0'
  fi
) )

keys=(direct_bs_amp_vs_var_bs_amp_diff off_two_backslash_var_kept_both glob_pattern_amp_backfills_match char_class_and_nonoverlap_matches inline_text_around_amp_position set_e_if_q_exempt_both_states subshell_eval_saved_shopt_restores two_file_dir_glob_vs_quoted_literal assignment_rhs_skips_glob_and_split parent_shopt_untouched_by_children)
vals=("$v1" "$v2" "$v3" "$v4" "$v5" "$v6" "$v7" "$v8" "$v9" "$v10")
all_ok=1
for v in "${vals[@]}"; do
  if [ "$v" != '1' ]; then all_ok=0; fi
done
if [ "$all_ok" -ne 1 ] || [ "${#keys[@]}" -ne 10 ]; then
  exit 1
fi
for k in "${keys[@]}"; do
  printf '%s=true\n' "$k"
done
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
direct_bs_amp_vs_var_bs_amp_diff=true
off_two_backslash_var_kept_both=true
glob_pattern_amp_backfills_match=true
char_class_and_nonoverlap_matches=true
inline_text_around_amp_position=true
set_e_if_q_exempt_both_states=true
subshell_eval_saved_shopt_restores=true
two_file_dir_glob_vs_quoted_literal=true
assignment_rhs_skips_glob_and_split=true
parent_shopt_untouched_by_children=true
```

进阶前两行 `direct_bs_amp_vs_var_bs_amp_diff=true` 与 `off_two_backslash_var_kept_both=true` 把「字面直接写在展开式里的 `\&`」和「从变量间接传进来的 `\&`」之间那层最容易混淆的差别拆清楚了。第一行同时测了四组值：字面直接在双引号展开式里写 `\&`（表达式形如 `"${s/abc/\&}"`）在 ON 下结果精确为 `'&-abc'`，在 OFF 下结果也精确为 `'&-abc'`——两条路径下反斜杠都不出现在最终结果里。而改用只含两个字符 `\&` 的变量传入时，ON 下结果仍是 `'&-abc'`，OFF 下却变成了 `'\&-abc'`（保留了反斜杠）。同样都是反斜杠加 `&`，直接写在双引号展开式里要经过双引号词法处理与替换语法处理两层叠加，而从变量展开进来的字符串只走参数替换自己的模板解析路径，所以 OFF 态下变量路径不再特殊处理反斜杠转义，连反斜杠带 `&` 原样保留。这就是为什么不建议凭记忆跨写法类推反斜杠数量，而是按「字面直接写」和「变量传入」两列分开对照。

第二行把变量里的反斜杠数量加倍再测：给 `rep_2bs` 做单引号赋值，值为 `'x\\&y'`，让变量内容包含 `x`、两个连续反斜杠、`&`、`y`。在 `shopt -s` 开启态下展开 `"${s/abc/$rep_2bs}"` 得到的精确字符串是 `'x\abcy-abc'`——注意结果里恰好只剩 1 个反斜杠！原因是开启态下模板解析遇到成对的连续反斜杠时把它当成一个字面反斜杠的转义序列、只输出单个反斜杠字符，而后面那个没有被转义保护的 `&` 正常展开为匹配到的 `abc`，于是拼成 `x` + `\` + `abc` + `y` 加后缀 `-abc`，得到含 1 个反斜杠的 `'x\abcy-abc'`。切到 OFF 关闭态后，模板不再解析 `&` 转义，变量内容原样照搬，结果精确是 `'x\\&y-abc'`——里面保留 2 个反斜杠再加字面 `&`。脚本里两个期望值都严格用 Bash 单引号字面量书写比对，双端实测逐字节一致。

第 3、4、5 三行 `glob_pattern_amp_backfills_match=true`、`char_class_and_nonoverlap_matches=true` 与 `inline_text_around_amp_position=true` 展示了 `&` 作为「实际匹配文本占位符」在通配模式下的真正威力。`pattern` 部分支持 Bash 通配模式，不要求只能是写死的固定字符串。固定串 `foo123bar` 用模式 `*123` 做替换：`*` 匹配前缀里的 `foo` 再接上字面 `123`，所以整段 `*123` 实际匹配到的文本是 `foo123`；替换为 `<&>` 后结果精确为 `'<foo123>bar'`——尖括号里装的是匹配到的具体内容 `foo123`，末尾没匹配的 `bar` 保留。这正是 Bash 参数替换里 `&` 不可替代的价值：当不同字符串的编号各不相同（比如 `foo123bar`、`foo456bar`），你没法在模板里写死要保留的数字，但用 `*123` 或更具体的模式配合 `&` 就能把实际匹配到的部分动态回填到新位置。另一个日常例子 `kv` 为 `'timeout=30'`，用 `"${kv/=/<&>}"` 把等号包成 `<=>` 得到精确 `'timeout<=>30'`。

字符组模式与非重叠行为由第 4 行钉死：字符串 `v` 为 `'v12x34'`，模式用字符组 `[0-9]`、替换模板写 `[&]` 并做双斜杠全局替换，结果精确等于 `'v[1][2]x[3][4]'`。注意 `[0-9]` 作为 glob 字符组每次只匹配一个数字字符，所以 1、2、3、4 各自成为一次独立匹配，每个 `&` 只回填那一位数字，最终被方括号分别包住，而不是把 `12` 或 `34` 整段连起来包。非重叠性质用变量 `gg` 赋值为 `'aaaa'` 来验证最直观：把 `aa` 全局替换成 `[&]` 得到精确 `'[aa][aa]'`——第 1 次匹配消费掉前两个 `a`，下一次匹配从第 3 个字符继续向后找，不会与上一次匹配重叠，也不会回头重扫替换后新插入的括号字符。第 5 行再看 `&` 前后自由拼接字面文本的位置：在 `run.log` 上把 `.log` 替换为 `<&_BACKUP>`，ON 下得 `'run<.log_BACKUP>'`（`&` 回填 `.log`，紧跟在 `&` 后面的字面 `_BACKUP` 直接接在它后面，前缀 `run` 保留），把 `run` 替换为 `<&>` 得 `'<run>.log'`；同一个 `<&_BACKUP>` 在 OFF 下则得到 `'run<&_BACKUP>'`。这证明 `&` 只是替换模板里的一个内联插入点，前后可以任意拼接标记符号和后缀词。

第 6、7 两行 `set_e_if_q_exempt_both_states=true` 与 `subshell_eval_saved_shopt_restores=true` 给出两种不依赖或少量依赖 `eval` 的安全恢复范式实测。第 6 行验证 `if shopt -q` 豁免 `set -e`：在内层子 shell 开启 `set -e` 的前提下，选项关闭时 `if` 条件里的 `shopt -q` 返回 1，脚本正常进入 `else` 分支把标志变量记为 0 并继续执行后续 printf，输出精确为以 IF_OK 开头后接竖线与 0 标志的固定串且子 shell 返回码为 0、stderr 为空；对称地在选项开启时测试，`if` 条件返回 0 走 `then` 分支记录为 1，输出同样精确且返回码为 0。Bash 对 `set -e` 的官方豁免场景就包括 `if`、`while`、`until` 的条件列表以及 `&&`、`||` 列表中的非末尾命令，所以把状态查询放在 `if` 条件里既不用 `|| :` 也不用 `eval`，是最干净的布尔状态保存法。

第 7 行验证「保存可恢复命令文本加 `eval`」的双向恢复：两个子 shell 都开 `set -e`，第一个初始 `shopt -s` 开启选项后把 saved 用命令替换加或分支冒号兜底存下 `shopt -p` 输出的命令字符串（此时值精确为 `'shopt -s patsub_replacement'`），接着故意 `shopt -u` 改成关闭，再执行 `eval "$saved"` 恢复，用 `shopt -q && st=on` 检查状态，实测输出精确为 `EVAL_OK` 接 `on`、返回码为 0。第二个初始 `shopt -u` 关闭选项，同样在命令替换里用或分支冒号兜底保存下恢复命令（值精确为 `'shopt -u patsub_replacement'`），再改成开启，然后 `eval` 恢复并用 `shopt -q || st=off` 检查（`||` 列表同样豁免 `set -e`），实测输出精确为 `EVAL_OFF` 接 `off`、返回码为 0。两条路径 stderr 都为空，证明 `|| :` 保存法在 ON 和 OFF 两种初始状态下都能既拿到正确恢复命令又不触发严格模式中止；使用时切记 `eval` 只针对这份内建 `shopt -p` 自己产出的固定格式字符串，绝不混入外部不可信内容。

最后 3 行 `two_file_dir_glob_vs_quoted_literal=true`、`assignment_rhs_skips_glob_and_split=true` 与 `parent_shopt_untouched_by_children=true` 完成通配、分词与作用域收尾。第 8 行把临时目录换成恰好放两个已知文件 `alpha_1.txt` 与 `beta_2.txt` 的目录（环境变量 `LC_ALL` 设为 C 保证按字节字典序排列），把 `abc` 替换为 `*` 后：不加双引号数组元素个数精确为 2，第 0 项精确为 `'alpha_1.txt'`、第 1 项精确为 `'beta_2.txt'`（`*` 匹配到了目录里全部文件并按序排开）；加双引号数组元素个数精确为 1、元素值精确为 `'*'`。同一脚本在只有 1 个文件的目录得到 1 个文件名、在 2 个文件的目录得到 2 个文件名——目录里文件一旦更多，未加引号的 `*` 会展开成任意多个参数，生产脚本给命令传参时这就是参数列表爆炸的温床。

第 9 行进一步区分「路径名通配」和「IFS 单词拆分」这两道后处理工序，以及纯赋值右侧的特殊豁免规则。在同一个含两个文件的目录里执行不带引号的纯赋值语句 star_assign=${src/abc/*}，变量值精确等于字面 `'*'`——Bash 在普通变量赋值的等号右侧不做分词也不做通配展开，跟放进数组括号当命令词位置处理不一样。再看含空格的替换模板 `rep_space`（单引号赋值为 `'x y'`）作用在 `'abc-abc'` 上：执行纯赋值语句 ws_assign=${s/abc/$rep_space} 得到的变量值精确是 `'x y-abc'`，中间空格完整保留为一个字符串；但把同样的未加引号展开放进数组元素位置 执行数组赋值 `cmd_args` 括号内放未加引号的 `${s/abc/$rep_space}` 时，数组长度变成 2，第 0 项精确是 `'x'`、第 1 项精确是 `'y-abc'`——空格触发了 IFS 分词把一段文本劈成两个词。同组未加引号的星号数组在该目录下也展开成 2 个元素。结论非常明确：把替换结果当字符串数据用时，永远写 `"${var/pat/rep}"` 加双引号；纯赋值右侧虽天然安全，但一旦下游还要把变量展开成命令参数，那时照样要加双引号。第 10 行最后回到作用域纪律：外层包在多组子 shell 里分别 `shopt -u` 和 `shopt -s` 后，父 shell 前后两次 `shopt -q` 的返回码完全相等（均保持初始的 0）且输出均为空，嵌套子 shell 内部从继承父状态出发改成关闭后查询返回码也符合 1 的预期——所有改动都被牢牢锁死在子 shell 生命周期内。

## 注意事项与适用边界

- 子 shell 隔离优先于手动保存恢复：临时改 `shopt` 时直接包在 `( ... )` 里执行，退出子 shell 自动恢复原选项，连 `eval` 都不需要。
- 用 `shopt -p` 保存恢复命令时，在命令替换内部追加或分支冒号空命令兜底避免返回码 1；`eval` 只恢复内建自身生成的文本。
- 断言含反斜杠的期望值统一用 Bash 单引号字面量（如 `'x\&y-abc'`），不要在双引号里堆反斜杠；改开关测试放子 shell，外层保持 `set +e`。
- 生成文本字符串的结果展开一律加双引号 `"${var/pat/rep}"`；未加引号时 `*` 会随当前目录文件漂移，空格会按 IFS 拆成多个参数。

