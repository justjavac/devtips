---
title: Bash 波浪号展开位置全解：冒号、加减小号与静默字面回退
slug: bash-tilde-expansion-assignment-colon-plus-minus
summary: 实测波浪号在赋值冒号、数组、命令实参和默认值里的展开规则，以及 ~- 与 ~user 的字面回退。
category: bash-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-08-08'
publishedAt: '2026-08-08'
tags:
- bash
- shell
- tilde
- expansion
- posix
---

本篇专讲 Bash 展开顺序中靠前的一步——**波浪号展开（tilde expansion）**：`~`、`~/路径`、`~+`、`~-`、`~user` 各自替换什么，`HOME`、`PWD`、`OLDPWD` 三个变量各自扮演什么角色，以及为什么同一个波浪号写在标量赋值 `=`/`:` 后、命令普通参数里、数组元素里或 `${var:-...}` 默认值里会得到截然不同的结果，全部结论在本机 Bash 5.3.20（Cygwin）与 Git Bash 5.2.26（MSYS）双端连跑实测且输出逐字节一致。

先从 `~+`、`~-` 与特殊用户的「静默不展开」说起，这三点几乎和多数人的直觉相反。`~+` 替换逻辑 `$PWD`，`~-` 替换 `$OLDPWD`，看似只是目录变量的语法糖；但当 `OLDPWD` **未设置（unset）**时，`~-` 不是报错（报错是 `cd -` 的行为），而是原样保留两个字面字符 `'~-'` 且 stderr 完全为空！若 `OLDPWD` 已设置但值为空字符串，`~-` 则替换成**空字符串（长度 0）**。对称地，`PWD` 未设置时 `~+` 也保留字面 `'~+'`，`PWD=''` 时变成空串。类似的，写 `~nonexistent_user_zz999` 查不到这个系统用户时，Bash 同样不报错，而是放弃展开保留字面原文——拼接用户输入时写错用户名不会收到警告，只会得到一个当前目录下以 `~` 开头的相对路径字符串。

位置规则则决定了波浪号在不在引号外会展开。标量赋值 RHS 中，紧跟第一个 `=` 后以及每个 `:` 后的未加引号波浪号都会展开（`~/bin:~/lib` 变成两个家目录子路径，对任何变量名都适用，不只 `PATH`）；但普通命令参数里的 `x:~/bar` 不展开冒号后的 `~`（只有参数词首的 `~` 展开），数组复合赋值元素 `:~/d` 即使冒号在元素第 1 个字符也不展开冒号后的 `~`。不过还有个更细的门类：词形如 `a=~/b` 且 `=` 前是**合法标识符**的实参，即便传给普通函数或外部命令也按赋值规则在 `=` 与 `:` 后展开；而 `a-b=~/b`（带连字符）、`1x=~/b`（数字开头）、`x:y=~/b`（冒号在等号前）都不满足标识符条件而保留字面。

引号遮蔽与回退路径同样有规律。单引号和双引号都会抑制波浪号（`"~/bin"` 仍是字面文本），所以「给含空格目录加引号」要写 `~/'my sub'` 或 `~/"sub two"/end`——把 `~` 裸露在引号外，后面的引号段照样拼到展开后的家目录后。`HOME` 被 `unset` 时裸 `~` 也不留字面波浪号，而是回退到系统用户数据库查到的家目录；而 `HOME` 的值本身被**原样**替换（`HOME` 是相对字符串则 `~` 也是相对字符串，`HOME` 末尾带斜杠则 `~/a` 会出现双斜杠）。最后 `~user`/`~+`/`~-` 的前缀边界以斜杠或词尾为准：`~+/sub` 展开而 `~+x` 被当成普通波浪号前缀保留字面。

## 操作与核心参数

下面的 `coreCode` 自建 `core_home`、`core_sub`、`core_old` 三个测试目录并临时设置 `HOME` 与 `OLDPWD`，结束恢复原 `HOME` 且清理目录。所有输出只打印 `yes`/`no`、长度或固定字面量 `~-`，绝不打印带随机目录的完整路径，跨轮输出逐字节一致。前五行确认裸 `~` 和 `~/sub/a.txt` 按 `HOME` 展开、`~+` 等于 `$PWD` 且 `~-` 等于 `OLDPWD`、`OLDPWD` 未设时 `~-` 为字面 `~-` 而设为空串时长度为 0、不存在的用户波浪号保留字面，三组错误流检查均为 `err_empty=yes`。

后两行对照上下文规则：标量赋值里冒号分隔的 `~` 全部展开（`colon_eq=yes`），部分加引号的 `~` 拼出家目录下含空格目录（`mix_eq=yes`）；普通实参 `x:~/bar` 保留字面（`arg_colon_lit=yes`），而合法标识符开头的 `a=~/bar` 形词在等号后展开（`id_eq_word_expands=yes`）；数组元素 `b:~/c` 与 `:~/d` 同样保留字面（`arr1_lit`、`arr2_lit` 为 yes）。最后一行未加引号的默认值 `${var:-~/def}` 展开为 `$HOME/def`（`unquoted_eq=yes`），而双引号内默认词保留字面 `'~/defq'`（`dq_literal=yes`）。

```bash
#!/usr/bin/env bash
td=$(pwd -P)
mkdir -p core_home/sub core_sub core_old || exit 1
trap 'rm -rf "$td/core_home" "$td/core_sub" "$td/core_old"' EXIT
orig_home=$HOME
export HOME="$td/core_home"
export OLDPWD="$td/core_old"
t1=~
t2=~/sub/a.txt
printf 'home_basic bare_eq=%s sub_eq=%s\n' "$([[ "$t1" == "$HOME" ]] && echo yes || echo no)" "$([[ "$t2" == "$HOME/sub/a.txt" ]] && echo yes || echo no)"
tp=~+; tm=~-
printf 'plus_minus plus_eq_pwd=%s minus_eq_oldpwd=%s\n' "$([[ "$tp" == "$PWD" ]] && echo yes || echo no)" "$([[ "$tm" == "$OLDPWD" ]] && echo yes || echo no)"
tm_u=$( ( unset OLDPWD; x=~-; printf '%s' "$x" ) 2> "$td/core_old/e1" )
te_len=$( ( export OLDPWD=''; y=~-; printf '%s' "${#y}" ) 2> "$td/core_old/e2" )
printf 'oldpwd_edges unset_val=%s err_empty=%s empty_len=%s\n' "$tm_u" "$([[ ! -s "$td/core_old/e1" ]] && echo yes || echo no)" "$te_len"
bu=$( { printf '%s' ~nonexistent_user_zz999; } 2> "$td/core_old/e3" )
printf 'unknown_user literal_eq=%s err_empty=%s\n' "$([[ "$bu" == '~nonexistent_user_zz999' ]] && echo yes || echo no)" "$([[ ! -s "$td/core_old/e3" ]] && echo yes || echo no)"
ac=~/bin:~/lib
m_mix=~/'my sub'
printf 'assign_tilde colon_eq=%s mix_eq=%s\n' "$([[ "$ac" == "$HOME/bin:$HOME/lib" ]] && echo yes || echo no)" "$([[ "$m_mix" == "$HOME/my sub" ]] && echo yes || echo no)"
show1() { printf '%s' "$1"; }
c_arg=$(show1 x:~/bar)
s_arg=$(show1 a=~/bar)
arr=(~/a b:~/c :~/d)
printf 'contexts arg_colon_lit=%s id_eq_word_expands=%s arr1_lit=%s arr2_lit=%s\n' \
  "$([[ "$c_arg" == 'x:~/bar' ]] && echo yes || echo no)" "$([[ "$s_arg" == "a=$HOME/bar" ]] && echo yes || echo no)" \
  "$([[ "${arr[1]}" == 'b:~/c' ]] && echo yes || echo no)" "$([[ "${arr[2]}" == ':~/d' ]] && echo yes || echo no)"
unset uv_def
pd=${uv_def:-~/def}
pdq="${uv_def:-"~/defq"}"
printf 'param_default unquoted_eq=%s dq_literal=%s\n' "$([[ "$pd" == "$HOME/def" ]] && echo yes || echo no)" "$([[ "$pdq" == '~/defq' ]] && echo yes || echo no)"
export HOME="$orig_home"
rm -rf "$td/core_home" "$td/core_sub" "$td/core_old"
trap - EXIT
```

| 实测展开结果与边界 | 触发条件与规则 | 实测展开结果与边界 |
|---|---|---|
| `~` 与 `~/path` | 波浪号前缀是裸 `~` 且后面是斜杠或词尾，取当前 `HOME` 值 | 等于 `$HOME` 或 `$HOME/sub/file.txt`；`HOME` 改动后跟随新值；`HOME` 本身若含尾部斜杠会原样保留成双斜杠 |
| `~+`（对 `PWD`）与 `~-`（对 `OLDPWD`） | `+` 或 `-` 后必须是 `/` 或词尾；变量已设置才替换其值 | `~+` 取逻辑 `$PWD`（含子 shell `cd` 后）；`PWD` 未设时 `~+` 留字面 `~+`，`PWD` 为空串时变空串；`~-` 与 `OLDPWD` 同理 |
| `~user` 查无此人 | `~` 到下一个斜杠或词尾之间作为用户名查 passwd 库，查不到则不展开 | 保留完整字面如 `~nonexistent_user_zz999`（含 `/sub` 后缀也保留），退出码正常且 stderr 为空 |
| `HOME` 未设置时的裸 `~` | `~` 不依赖 `$HOME` 字符串是否存在的开关，而回退查系统用户家目录 | 实测长度大于 0、不是字面 `~`、含 `/` 路径分隔符；具体绝对路径随运行账户而变，脚本只断言这三项不变量 |
| 标量赋值 = 与 `:` 后 | 赋值号右侧紧跟 = 的位置以及每个冒号 `:` 后面的未引号 `~` | `~/bin:~/lib` 全展开；`foo:~:~/b` 展开为 `foo:` 加家目录再接冒号家目录路径；但 `x~/y` 词中间的 `~` 不展开 |
| 声明内建与命令环境前缀 | `export`、`declare`、`local`、`readonly` 的赋值参数，及命令前临时环境变量赋值 | 这些赋值上下文全部按 =/`:` 后规则展开；环境前缀如 MYT=~/sub 传给子进程的变量值已是展开后的完整路径 |
| 普通命令实参里的 name=value 形词 | 首段 = 前是合法 shell 标识符（字母/下划线开头，仅字母数字下划线）时按赋值规则展开 | a=~/b 和 A_B_C=~/b:~/c 在函数/外部实参中也展开；a-b=、1x=、x:y= 开头不是合法标识符而保留字面 |
| 普通参数非赋值词与数组元素 | 非 name= 词只在词首展开 `~`；数组元素之间是独立词不是标量赋值 RHS | 参数 `x:~/bar` 留字面；数组 `(~/a b:~/c :~/d ~+/e)` 里第 0、3 项展开，第 1、2 项分别留字面 `b:~/c` 与 `:~/d` |
| 部分引号与转义反斜杠 | 只看 `~` 字符本身是否被引号或反斜杠保护，与后面段是否加引号无关 | `~/'my sub'` 展开为家目录加空格目录；整段双引号 `"~/bin"` 或 `\~/bin` 转义波浪号均保留字面 `~/bin` |
| 参数默认值 `${var:-word}` 等 | 未加引号的默认词按赋值式规则做波浪号展开；外层双引号内或 `:+` 未触发时不展开 | `${v:-~/def}` 展开为 `$HOME/def`、`${v:-x:~/d2}` 中冒号后也展开；双引号内默认词保留字面 `'~/defq'`；${v:=...} 有副作用赋值 |

## 路径列表变量拼装与不可信目录输入防护

设想你在维护一组跨平台 shell 工具，其中有自定义搜索路径变量（类似 `PATH` 用冒号分隔多个目录）。你希望配置文件或赋值语句里写 `~/plugins:~/local/plugins` 时自动展开成家目录路径——Bash 标量赋值 RHS 在 `=` 和每个 `:` 后天然支持这种展开，不限变量名叫 `PATH`。但同样的写法放进普通命令位置参数或数组元素里，冒号后的 `~` 就不展开了！所以凡是要走冒号列表展开的配置，优先用赋值语句、`export`/`declare` 赋值参数或未加引号的 `${var:-...}` 默认词传递；若手里已经是普通字符串变量 `$spec`，展开时机已过，应自己按 `:` 切分逐段处理，不要随便用 `eval` 重放字符串引入注入风险。

第二类是外部用户输入家目录缩写时的静默回退风险。脚本若把用户输入拼成 `~$1/sub` 表示某用户家目录，一旦 `$1` 输错用户名，Bash 不报错也不写 stderr，直接留下 `'~typo_user/sub'`；后续 `mkdir -p` 或 `cp` 就会在当前目录建出以 `~` 开头的相对目录。同理 `OLDPWD` 未设置时 `~-` 留字面 `'~-'`，`PWD` 被 unset 时 `~+` 留字面 `'~+'`。防护很直接：对展开的 `~user` 结果先用 `[[ "$val" == "~"* ]]` 检查是否仍以波浪号开头，若是则主动报错终止，别带着未展开路径继续操作文件；脚本里依赖 `OLDPWD` 前也可用 `${OLDPWD+x}` 先判断变量是否已设置。

第三类是含空格路径的引号写法与默认值模板。家目录下若有个 `'my plugins'` 目录，写 `dest="~/my plugins"` 只会得到字面相对路径（双引号抑制波浪号展开）；正确写法是 `dest=~/"my plugins"`，把 `~` 留在外面展开、空格目录名放双引号里拼接。函数里设可选默认路径同理：写 `p=${1:-~/default}`（默认词不被内层双引号包住）能展开成 `$HOME/default`；写成把默认词再包一层双引号的形式则会保留字面 `'~/default'`。还要分清 `~+` 与 `~` 的分工：`~+` 取逻辑 `$PWD`，子 shell 里 `cd` 进子目录后 `~+` 跟着变，而 `~` 始终锚定 `$HOME`——临时切目录时可用前者记位置、后者做基准。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
#!/usr/bin/env bash
# Pure ASCII tilde expansion checks. No set -e. Restore env at end.

fail() { printf 'TILDE_FAIL: %s\n' "$1" >&2; exit 1; }

work_rel=".bf_tilde_$$"
mkdir -p "$work_rel" || fail 'mkdir_work'
work_abs=$(cd "$work_rel" && pwd) || fail 'work_abs'
trap 'rm -rf "$work_abs"' EXIT

mkdir -p "$work_abs/home_test/sub" "$work_abs/sub" "$work_abs/old_dir" || fail 'mkdir_dirs'
export HOME="$work_abs/home_test"
export OLDPWD="$work_abs/old_dir"

# 1. ~ and ~/path expand from HOME and track HOME changes
t1=~
t2=~/sub/file.txt
[[ "$t1" == "$HOME" ]] || fail 't1_home'
[[ "$t2" == "$HOME/sub/file.txt" && "$t2" != '~/sub/file.txt' ]] || fail 't2_sub'
( export HOME="$work_abs/old_dir"; ha=~; [[ "$ha" == "$work_abs/old_dir" && "$ha" != "$t1" ]] ) || fail 'home_change'

# 2. ~+ is logical PWD and ~- is OLDPWD
tplus=~+
tminus=~-
[[ "$tplus" == "$PWD" ]] || fail 'tplus_pwd'
[[ "$tminus" == "$OLDPWD" ]] || fail 'tminus_oldpwd'
sub_out=$( (
  cd "$work_abs/sub" || exit 9
  tp=~+
  tms=~-
  [[ "$tp" == "$PWD" && "$tms" == "$OLDPWD" && "$tp" != '~+' ]] || exit 2
  printf '%s' 'SUB_PWD_OK'
) 2>"$work_abs/e_subpwd" )
[[ "$sub_out" == 'SUB_PWD_OK' && ! -s "$work_abs/e_subpwd" ]] || fail 'subshell_plus_minus'

# 3. ~- when OLDPWD unset vs empty string, contrast with cd -
: > "$work_abs/e_tm_unset"
tm_un=$( ( unset OLDPWD; tm=~-; printf '%s' "$tm" ) 2>"$work_abs/e_tm_unset" )
rc_un=$?
[[ $rc_un -eq 0 && "$tm_un" == '~-' && ! -s "$work_abs/e_tm_unset" ]] || fail 'tm_unset_literal'
: > "$work_abs/e_tm_empty"
tm_em_len=$( ( export OLDPWD=''; tm2=~-; printf '%s' "${#tm2}" ) 2>"$work_abs/e_tm_empty" )
[[ "$tm_em_len" == '0' && ! -s "$work_abs/e_tm_empty" ]] || fail 'tm_empty_zero_len'
em_argc=$( ( export OLDPWD=''; set -- ~-; printf '%s' "$#" ) 2>"$work_abs/e_emargc" )
[[ "$em_argc" == '1' && ! -s "$work_abs/e_emargc" ]] || fail 'tm_empty_set_argc'
( unset OLDPWD; cd - >"$work_abs/o_cdm" 2>"$work_abs/e_cdm" )
rc_cd=$?
[[ $rc_cd -ne 0 && -s "$work_abs/e_cdm" ]] || fail 'cd_minus_fails_when_oldpwd_unset'

# 4. ~+ when PWD unset vs PWD empty string
: > "$work_abs/e_tp_unset"
tp_un=$( ( unset PWD; tp=~+; printf '%s|%s' "$tp" "${#tp}" ) 2>"$work_abs/e_tp_unset" )
[[ "$tp_un" == '~+|2' && ! -s "$work_abs/e_tp_unset" ]] || fail 'tp_unset_literal'
: > "$work_abs/e_tp_empty"
tp_em_len=$( ( export PWD=''; tp2=~+; printf '%s' "${#tp2}" ) 2>"$work_abs/e_tp_empty" )
[[ "$tp_em_len" == '0' && ! -s "$work_abs/e_tp_empty" ]] || fail 'tp_empty_zero_len'

# 5. nonexistent user tilde remains literal, no stderr
: > "$work_abs/err_user"
t_baduser=$( { printf '%s' ~nonexistent_user_zz999; } 2>"$work_abs/err_user" )
[[ "$t_baduser" == '~nonexistent_user_zz999' && ! -s "$work_abs/err_user" ]] || fail 'baduser_literal'
: > "$work_abs/err_user2"
t_baduser_sub=$( { printf '%s' ~nonexistent_user_zz999/sub; } 2>"$work_abs/err_user2" )
[[ "$t_baduser_sub" == '~nonexistent_user_zz999/sub' && ! -s "$work_abs/err_user2" ]] || fail 'baduser_sub_literal'
set -- ~nonexistent_user_zz999
[[ $# -eq 1 && "$1" == '~nonexistent_user_zz999' ]] || fail 'baduser_arg_count'

# 6. HOME unset: bare ~ falls back to system home, not literal '~'
: > "$work_abs/e_nh"
nh_check=$( (
  unset HOME
  t_nh=~
  [[ ${#t_nh} -gt 0 && "$t_nh" != '~' && "$t_nh" == */* ]] || exit 3
  printf '%s' 'NH_OK'
) 2>"$work_abs/e_nh" )
[[ "$nh_check" == 'NH_OK' && ! -s "$work_abs/e_nh" ]] || fail 'home_unset_fallback'

# 7. scalar assignment '=' and ':' after-expansion and non-boundary cases
a_eq=~/bin
a_colon=~/bin:~/lib:~/third
c1=foo:~:~/b
c3=:~/y
c2=x~/y
c5=a~b
[[ "$a_eq" == "$HOME/bin" ]] || fail 'a_eq'
[[ "$a_colon" == "$HOME/bin:$HOME/lib:$HOME/third" ]] || fail 'a_colon'
[[ "$c1" == "foo:$HOME:$HOME/b" ]] || fail 'c1_colon'
[[ "$c3" == ":$HOME/y" ]] || fail 'c3_colon_start'
[[ "$c2" == 'x~/y' ]] || fail 'c2_mid_word_literal'
[[ "$c5" == 'a~b' ]] || fail 'c5_literal'

# 8. export / declare / local / readonly / command env prefix assignment
export EXP_TILDE=~/expdir
declare DECL_TILDE=~/decldir
[[ "$EXP_TILDE" == "$HOME/expdir" ]] || fail 'export_tilde'
[[ "$DECL_TILDE" == "$HOME/decldir" ]] || fail 'declare_tilde'
f_loc() { local L_T=~/loc; [[ "$L_T" == "$HOME/loc" ]]; }
f_loc || fail 'local_tilde'
( readonly R_T=~/ro; [[ "$R_T" == "$HOME/ro" ]] ) || fail 'readonly_tilde'
cat > "$work_abs/child_env.sh" <<'EOF_ENV'
printf '%s' "$MYT"
EOF_ENV
myt=$(MYT=~/sub "$BASH" "$work_abs/child_env.sh" 2>"$work_abs/e_env")
[[ "$myt" == "$HOME/sub" && ! -s "$work_abs/e_env" ]] || fail 'prefix_env_tilde'

# 9. ordinary command args after colon vs array elements
show_arg() { printf '%s' "$1"; }
r_colon_arg=$(show_arg x:~/bar)
r_start_arg=$(show_arg ~/bar)
[[ "$r_colon_arg" == 'x:~/bar' ]] || fail 'arg_colon_literal'
[[ "$r_start_arg" == "$HOME/bar" ]] || fail 'arg_start_expand'
arr=(~/a b:~/c :~/d ~+/e)
[[ ${#arr[@]} -eq 4 ]] || fail 'arr_len'
[[ "${arr[0]}" == "$HOME/a" ]] || fail 'arr0'
[[ "${arr[1]}" == 'b:~/c' ]] || fail 'arr1'
[[ "${arr[2]}" == ':~/d' ]] || fail 'arr2'
[[ "${arr[3]}" == "$PWD/e" ]] || fail 'arr3'

# 10. parameter default ${var:-...} tilde rules and simple quotes
unset unset_t_var
p_def=${unset_t_var:-~/def}
p_colon_def=${unset_t_var:-x:~/d2}
r_dq_def="${unset_t_var:-"~/defq"}"
q_sq='~/bin'
q_dq="~/bin"
[[ "$p_def" == "$HOME/def" ]] || fail 'p_def'
[[ "$p_colon_def" == "x:$HOME/d2" ]] || fail 'p_colon_def'
[[ "$r_dq_def" == '~/defq' ]] || fail 'r_dq_def_literal'
[[ "$q_sq" == '~/bin' && "$q_dq" == '~/bin' ]] || fail 'q_quotes_literal'

printf '%s=true\n' \
  basic_tilde_and_slash_expand_home \
  tilde_plus_minus_and_logical_pwd \
  tilde_minus_oldpwd_unset_vs_empty \
  tilde_plus_pwd_unset_vs_empty \
  nonexistent_user_tilde_keeps_literal \
  home_unset_bare_tilde_passwd_fallback \
  assign_equals_colon_and_word_middle \
  export_declare_local_and_prefix_env \
  plain_cmd_arg_colon_and_array_elements \
  param_default_tilde_and_quotes
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
basic_tilde_and_slash_expand_home=true
tilde_plus_minus_and_logical_pwd=true
tilde_minus_oldpwd_unset_vs_empty=true
tilde_plus_pwd_unset_vs_empty=true
nonexistent_user_tilde_keeps_literal=true
home_unset_bare_tilde_passwd_fallback=true
assign_equals_colon_and_word_middle=true
export_declare_local_and_prefix_env=true
plain_cmd_arg_colon_and_array_elements=true
param_default_tilde_and_quotes=true
```

![Bash 波浪号展开位置全解：冒号、加减小号与静默字面回退 终端实测输出截图](/images/bash-tilde-expansion-assignment-colon-plus-minus-output.png)

前两项 `basic_tilde_and_slash_expand_home=true` 和 `tilde_plus_minus_and_logical_pwd=true` 验证最基础的 `~` 与两个目录变量替换。基础项在导出 `HOME` 指向沙盒 `home_test` 后确认 t1=~ 等于 `$HOME`，t2=~/sub/file.txt 等于 `$HOME/sub/file.txt` 且不等于字面 `'~/sub/file.txt'`；子 shell 把 `HOME` 改指向 `old_dir` 后裸 `~` 立即跟随新值，证明 `~` 读的是当前 `HOME` 而不是进程启动时快照。加减号项确认顶层 tplus=~+ 等于逻辑 `$PWD`、tminus=~- 等于 `OLDPWD`；子 shell 里 `cd` 进 `$work_abs/sub` 后 tp=~+ 等于当时的逻辑 `$PWD`（不等于 `'~+'`），tms=~- 仍等于外部设置的 `OLDPWD`，整个子 shell stderr 文件为空。这说明 `~+` 绑定的是当前目录变量而 `~` 绑定家目录变量，两套来源互不串扰，子 shell 的临时 `cd` 只影响 `~+` 不影响 `~`。

接下来四项 `tilde_minus_oldpwd_unset_vs_empty=true`、`tilde_plus_pwd_unset_vs_empty=true`、`nonexistent_user_tilde_keeps_literal=true`、`home_unset_bare_tilde_passwd_fallback=true` 全是「变量未设或值异常时的回退」。`OLDPWD` 边界项在子 shell `unset OLDPWD` 后执行 tm=~-：结果精确等于字面 `'~-'`、退出码 0、stderr 文件为空；改成 OLDPWD=''（已设置但为空）后 `tm2` 长度精确为 **0**，且 `set -- ~-` 的位置参数个数仍为 **1**（空词保留）。作为对照，同样在 `OLDPWD` 未设下执行 `cd -` 返回非零退出码且 stderr 文件非空——`~-` 是词法替换，`cd -` 是命令动作。`PWD` 对 `~+` 的测试完全对称：`unset PWD` 时 `tp` 为字面 `'~+'` 且长度 2、stderr 为空；PWD='' 时长度归零。不存在用户项对 `~nonexistent_user_zz999` 和带后缀 `~nonexistent_user_zz999/sub` 都确认原样保留字面、stderr 为空，`set --` 后参数数为 1。`HOME` 未设置回退项在 `unset HOME` 子 shell 里验证裸 `t_nh` 长度大于 0、不等于 `'~'`、且含 `/`——`~` 回退到系统用户库家目录而非留波浪号（不断言具体路径以兼容不同账户）。

赋值上下文两项 `assign_equals_colon_and_word_middle=true` 和 `export_declare_local_and_prefix_env=true` 覆盖标量 =/`:` 与声明内建/环境前缀。标量项里 `a_eq` 为 `$HOME/bin`，`a_colon`（`~/bin:~/lib:~/third`）展开为三段拼接路径，证明冒号后 `~` 展开不限于名叫 `PATH` 的变量。更细的 `c1`（`foo:~:~/b`）结果等于 `'foo:'` 加 `HOME` 再加 `':'` 加 `HOME` 再加 `'/b'`，`c3`（`:~/y`）展开成冒号加 `$HOME/y`——只要冒号后紧跟未引号 `~`（哪怕紧跟在值首冒号或另一冒号后）都展开；而 `c2`（`x~/y`）和 `c5`（`a~b`）因 `~` 前不是 = 或 `:` 边界，完整保留字面 `'x~/y'` 和 `'a~b'`。声明与环境前缀项确认 `export` 的 `EXP_TILDE` 和 `declare` 的 `DECL_TILDE` 都展开到 `$HOME` 下，函数内 `local L_T` 与只读 `readonly R_T` 赋值也展开；自建子脚本只回显 `MYT` 环境值，父脚本用 MYT=~/sub 作命令前缀启动它，子进程收到的已经是 `$HOME/sub` 完整字符串，stderr 为空。

最后两项 `plain_cmd_arg_colon_and_array_elements=true` 和 `param_default_tilde_and_quotes=true` 对照普通参数、数组元素与默认词。命令参数里 `show_arg x:~/bar` 返回字面 `'x:~/bar'` 而 `show_arg ~/bar` 返回 `$HOME/bar`：普通非赋值词只有词首 `~` 展开。数组 arr=(~/a b:~/c :~/d ~+/e) 长度为 4，`arr[0]` 是 `$HOME/a`、`arr[3]` 是 `$PWD/e`，但 `arr[1]` 是 `'b:~/c'`，连冒号在第 1 个字符的 `arr[2]` 也是字面 `':~/d'`——数组元素是独立词，不吃标量 RHS 的冒号展开规则。默认词测试中未加引号 `${...:-~/def}` 展开成 `$HOME/def`、`${...:-x:~/d2}` 展开成 `'x:'` 加家目录路径加 `/d2`（默认词按赋值式规则处理所以冒号后也展开），而默认词内部再套双引号的形式保留字面 `'~/defq'`；单引号 `'~/bin'` 和双引号 `"~/bin"` 同样都不展开。

## 常见报错与排查对照

这张表针对波浪号展开特有的「静默不报错」和「位置不一致」现象给出排查手段。查无此人的 `~user`、`OLDPWD` 未设的 `~-`、位置不符合条件的 `~` 都安静地产出字面文本，不看 stderr 根本发现不了。排查脚本路径问题时应先用 `[[ ... ]]` 把展开结果与预期路径或波浪号字面模式比较确认展开成功，再交给 `cd` 或文件命令执行。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 路径参数变成当前目录下以 `~` 开头的相对目录 | 使用了 `~` 加拼错的用户名，Bash 查不到用户时不报错而保留字面 `~user` | 展开后先判断结果是否仍以字面 `~` 开头；外部用户名拼进路径前先用系统账户查询校验存在性 |
| 写了 `"~/dir with space"` 后 cd 失败或路径不对 | 双引号把 `~` 也包住，抑制了波浪号展开，结果字符串以字面波浪号开头 | 改成 `~/"dir with space"`：让 `~` 留在引号外展开，空格目录名留在引号内保护 |
| 数组里写 `:~/d` 期望展开成冒号加家目录结果没展开 | 数组复合赋值的每个元素是独立词，不适用标量 RHS 的冒号后展开规则 | 把数组元素写成 `$HOME/d` 显式变量展开（注意双引号或赋值拼接），不要指望 `:~/` 在数组里触发 |
| `~-` 没有切到预期目录，变量值是字面 `~-` | 脚本在干净非交互 shell 里 `OLDPWD` 未设置，波浪号展开保留字面 `~-` | 先用 `${OLDPWD+x}` 判断变量是否已设置并校验非空；需要按旧目录切回时用记录好的绝对路径变量而不是依赖 `~-` |
| `cd -` 报错退出但单独赋值 x=~- 却不报错 | `cd` 内建要求 `OLDPWD` 存在并切换目录；`~-` 只是词法波浪号替换，缺变量时原样保留 | 区分「命令执行」和「字符串展开」两种语义：脚本里不要把 x=~- 当成 `cd -` 成功与否的检查手段 |
| 命令参数 a-b=~/x 没展开而 a=~/x 展开了 | Bash 只对 = 前是合法标识符的 name=value 词在实参位置套用赋值展开，连字符/数字开头不符合 | 给普通命令传路径参数时直接写 `~/x`（词首展开）或在脚本内先赋给合法变量再传变量值，别依赖特殊 name= 形参 |
| 把 `HOME` 末尾加了 `/` 后拼出的路径出现双斜杠 | 波浪号展开把 `HOME` 值原样拼到剩余 `/...` 前面，不清理重复斜杠 | 规范化 `HOME` 时不要带尾部斜杠；`~` 本身替换后也已含 `HOME` 原文，拼接用 `~` 加相对子路径即可 |
| 未加引号默认值 `${v:-~/x}` 正常展开，套上双引号却不展开 | 外层双引号内的嵌套双引号词阻止波浪号展开，默认词保留 `~/x` 字面 | 需要展开默认波浪号时写 p=${v:-~/x}（在赋值 RHS 上整体不加引号也可防止分词）或先赋变量再用双引号引用 `$p` |

## 引号部分遮蔽、合法标识符判定与参数展开变体进阶

进阶脚本压测复合词法位置：部分引号下 `~` 裸露在外的拼接、反斜杠与引号保护、`~+`/`~-` 的 `+`/`-` 后必须紧跟斜杠或词尾的边界（`~+x`、`~~` 留字面）；以及 `${var:=...}` 的副作用、`${var:+...}` 未设时为空、`${v:-~}` 裸波浪号默认值和 `HOME` 相对值/尾斜杠原样保留行为。

随后验证普通实参中 `name=value` 词按赋值展开的合法标识符条件（`a-b=`、`1x=`、`x:y=` 不展开），对照 heredoc 正文不展开波浪号而 here-string 词展开波浪号，实测花括号先于波浪号展开的 `set -- {~,~/b}`、混合数组、`~` 与引号在冒号两侧混排的行为，以及 `cd -` 成功对照和 `cd` 后 `~` 锚 `HOME`、`~+` 锚 `$PWD` 的分工。

```bash
#!/usr/bin/env bash
# Pure ASCII advanced tilde expansion checks. No set -e.

fail() { printf 'TILDE_ADV_FAIL: %s\n' "$1" >&2; exit 1; }

work_rel=".bf_tilde_adv_$$"
mkdir -p "$work_rel" || fail 'mkdir_work'
work_abs=$(cd "$work_rel" && pwd) || fail 'work_abs'
trap 'rm -rf "$work_abs"' EXIT

mkdir -p "$work_abs/home_test/sub" "$work_abs/sub" "$work_abs/old_dir" || fail 'mkdir_dirs'
export HOME="$work_abs/home_test"
export OLDPWD="$work_abs/old_dir"

# 1. partial quotes keep tilde prefix unquoted and expand
m_mix=~/'my sub'
whole_q=~/"sub/inner"
part_q=~/"sub two"/end
whole_dq="~/my sub"
[[ "$m_mix" == "$HOME/my sub" ]] || fail 'm_mix'
[[ "$whole_q" == "$HOME/sub/inner" ]] || fail 'whole_q'
[[ "$part_q" == "$HOME/sub two/end" ]] || fail 'part_q'
[[ "$whole_dq" == '~/my sub' && "$m_mix" != "$whole_dq" ]] || fail 'whole_dq_contrast'

# 2. backslash-escaped or quoted tilde never expands
e1=\~/bin
e2=\~
q1='~+'
q2="~-"
q3='~'
[[ "$e1" == '~/bin' ]] || fail 'e1_escaped'
[[ "$e2" == '~' ]] || fail 'e2_escaped'
[[ "$q1" == '~+' && "$q2" == '~-' && "$q3" == '~' ]] || fail 'q_special_literals'

# 3. ~+ and ~- special forms require slash or end of word after +/-, otherwise ~user-like prefix
tp2=~+/sub
tm2=~-/sub
w4=~-/
w1=~+x
w2=~-x
w3=~~
[[ "$tp2" == "$PWD/sub" ]] || fail 'tp2_sub'
[[ "$tm2" == "$OLDPWD/sub" ]] || fail 'tm2_sub'
[[ "$w4" == "$OLDPWD/" ]] || fail 'w4_slash'
[[ "$w1" == '~+x' && "$w2" == '~-x' && "$w3" == '~~' ]] || fail 'w_special_followers'

# 4. ${var:=...} side effect, ${var:+...} empty when unset, bare ~ default
unset uv1 uv2
pe1=${uv1:=~/assigned}
pe2=${uv2:+~/yes}
pe3=${uv1:+~/now_set}
pe4=${uv2:-~}
[[ "$pe1" == "$HOME/assigned" && "$uv1" == "$HOME/assigned" ]] || fail 'pe1_colonequal'
[[ ${#pe2} -eq 0 && -z "$pe2" ]] || fail 'pe2_plus_unset_empty'
[[ "$pe3" == "$HOME/now_set" ]] || fail 'pe3_plus_set'
[[ "$pe4" == "$HOME" ]] || fail 'pe4_bare_tilde_default'

# 5. HOME value used verbatim: relative HOME gives relative ~, trailing slash kept
rel_out=$( (
  export HOME='rel_home_xyz'
  rt=~
  rs=~/a
  [[ "$rt" == 'rel_home_xyz' && "$rs" == 'rel_home_xyz/a' ]] || exit 2
  printf '%s' 'REL_HOME_OK'
) 2>"$work_abs/e_relh" )
[[ "$rel_out" == 'REL_HOME_OK' && ! -s "$work_abs/e_relh" ]] || fail 'home_relative'
sl_out=$( (
  export HOME="$work_abs/home_test/"
  rs2=~/a
  [[ "$rs2" == "$HOME/a" && "$rs2" != "$work_abs/home_test/a" ]] || exit 3
  printf '%s' 'SLASH_HOME_OK'
) 2>"$work_abs/e_slh" )
[[ "$sl_out" == 'SLASH_HOME_OK' && ! -s "$work_abs/e_slh" ]] || fail 'home_trailing_slash'

# 6. name=value argument words expand like assignments ONLY for valid identifier names
show1() { printf '%s' "$1"; }
r_eq=$(show1 a=~/b)
r_hyp=$(show1 a-b=~/b)
r_dig=$(show1 1x=~/b)
r_coleq=$(show1 x:y=~/b)
r_idcolon=$(show1 A_B_C=~/b:~/c)
[[ "$r_eq" == "a=$HOME/b" ]] || fail 'r_eq_valid_id'
[[ "$r_hyp" == 'a-b=~/b' ]] || fail 'r_hyp_invalid_id'
[[ "$r_dig" == '1x=~/b' ]] || fail 'r_dig_invalid_id'
[[ "$r_coleq" == 'x:y=~/b' ]] || fail 'r_coleq_colon_before_eq'
[[ "$r_idcolon" == "A_B_C=$HOME/b:$HOME/c" ]] || fail 'r_idcolon_colon_rhs'

# 7. heredoc body never tilde-expands even unquoted, here-string word does
hb=$(cat <<EOF_H
~/
EOF_H
)
hb2=$(cat <<EOF_H2
$HOME/x
EOF_H2
)
[[ "$hb" == '~/' ]] || fail 'heredoc_tilde_literal'
[[ "$hb2" == "$HOME/x" ]] || fail 'heredoc_var_expands'
read -r l1 <<< ~
[[ "$l1" == "$HOME" ]] || fail 'herestring_tilde_expands'

# 8. brace expansion before tilde expansion, mixed array forms
br_out=$( (
  set -- {~,~/b}
  [[ $# -eq 2 && "$1" == "$HOME" && "$2" == "$HOME/b" ]] || exit 2
  printf '%s' 'BRACE_OK'
) 2>"$work_abs/e_br" )
[[ "$br_out" == 'BRACE_OK' && ! -s "$work_abs/e_br" ]] || fail 'brace_tilde'
arr2=(~ ~+ ~- '~/')
[[ ${#arr2[@]} -eq 4 ]] || fail 'arr2_len'
[[ "${arr2[0]}" == "$HOME" && "${arr2[1]}" == "$PWD" ]] || fail 'arr2_01'
[[ "${arr2[2]}" == "$OLDPWD" && "${arr2[3]}" == '~/' ]] || fail 'arr2_23'

# 9. mixed quotes around colons in assignment RHS and cd - success contrast
pl=~/bin:"~/raw":~+/tools
pq=~:"~":~
[[ "$pl" == "$HOME/bin:~/raw:$PWD/tools" ]] || fail 'pl_mixed_colon_quote'
[[ "$pq" == "$HOME:~:$HOME" ]] || fail 'pq_colon_quote_colon'
cdm_ok=$( (
  cd "$work_abs/sub" || exit 4
  cd - >"$work_abs/o_cdm_ok" 2>"$work_abs/e_cdm_ok" || exit 5
  [[ -s "$work_abs/o_cdm_ok" && ! -s "$work_abs/e_cdm_ok" ]] || exit 6
  printf '%s' 'CD_MINUS_OK'
) 2>"$work_abs/e_cdm_outer" )
[[ "$cdm_ok" == 'CD_MINUS_OK' && ! -s "$work_abs/e_cdm_outer" ]] || fail 'cd_minus_when_oldpwd_set'

# 10. ~ follows HOME while ~+ follows current logical PWD after cd in subshells
cd_out=$( (
  t_before=~
  cd "$work_abs/sub" || exit 2
  t_in_sub=~
  tp_in_sub=~+
  [[ "$t_before" == "$HOME" && "$t_in_sub" == "$HOME" ]] || exit 3
  [[ "$tp_in_sub" == "$PWD" && "$tp_in_sub" != "$HOME" ]] || exit 4
  ( tp_deep=~+; [[ "$tp_deep" == "$PWD" ]] ) || exit 5
  printf '%s' 'PWD_VS_HOME_OK'
) 2>"$work_abs/e_cd_pwd" )
[[ "$cd_out" == 'PWD_VS_HOME_OK' && ! -s "$work_abs/e_cd_pwd" ]] || fail 'tilde_home_vs_plus_pwd'

printf '%s=true\n' \
  partial_quote_tilde_outside_quotes \
  escaped_and_quoted_tildes_literal \
  tilde_plus_minus_suffix_requires_slash \
  param_assign_and_plus_default_variants \
  home_verbatim_relative_and_trailing_slash \
  equals_form_args_need_valid_identifier \
  heredoc_literal_vs_herestring_tilde \
  brace_then_tilde_and_mixed_array \
  mixed_colon_quotes_and_cd_minus_set \
  tilde_tracks_home_plus_tracks_pwd
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
partial_quote_tilde_outside_quotes=true
escaped_and_quoted_tildes_literal=true
tilde_plus_minus_suffix_requires_slash=true
param_assign_and_plus_default_variants=true
home_verbatim_relative_and_trailing_slash=true
equals_form_args_need_valid_identifier=true
heredoc_literal_vs_herestring_tilde=true
brace_then_tilde_and_mixed_array=true
mixed_colon_quotes_and_cd_minus_set=true
tilde_tracks_home_plus_tracks_pwd=true
```

前三项 `partial_quote_tilde_outside_quotes=true`、`escaped_and_quoted_tildes_literal=true`、`tilde_plus_minus_suffix_requires_slash=true` 卡死引号与词首边界。部分引号项里 `~/'my sub'`、`~/"sub/inner"` 和 `~/"sub two"/end` 三个值分别精确等于 `$HOME/my sub`、`$HOME/sub/inner` 和 `$HOME/sub two/end`（引号内空格完整保留且赋值 RHS 不分词），而对照组 `whole_dq` 把整段写进双引号得到字面 `'~/my sub'` 且不等于展开值——说明 `~` 本身不被引号包住就能展开，后面剩余部分加不加引号只保护剩余文本拼接。转义与引号项确认反斜杠 `\~/bin` 得 `'~/bin'`、`\~` 得 `'~'`，单引号 `'~+'`、双引号 `"~-"` 与 `'~'` 均原样保留。后缀边界项确认 `~+/sub`、`~-/sub`、`~-/` 分别展开为 `$PWD/sub`、`$OLDPWD/sub` 与 `$OLDPWD/`，但 `~+x` 为字面 `'~+x'`、`~-x` 为 `'~-x'`、`~~` 为 `'~~'`——`+`/`-` 只有紧跟 `/` 或词尾才是特殊形式，否则整段当用户名查库失败保留原文。

参数变体与 `HOME` 值 `param_assign_and_plus_default_variants=true` 和 `home_verbatim_relative_and_trailing_slash=true` 揭示赋值副作用和原样拼接。${uv1:=~/assigned} 的返回值 `pe1` 是展开后的 `$HOME/assigned`，同时变量 `uv1` 本身也被赋成这个展开后的字符串；而 `uv2` 未设时 `${uv2:+~/yes}` 结果长度精确为 **0**（替代词未启用所以不展开），给 `uv1` 赋值后 `${uv1:+~/now_set}` 启用并展开成 `$HOME/now_set`，默认词为裸 `~` 的 `${uv2:-~}` 展开成 `$HOME`。`HOME` 原样测试里子 shell 设 `HOME` 为 `'rel_home_xyz'` 后，`~` 变成相对字符串 `'rel_home_xyz'`、`~/a` 变成 `'rel_home_xyz/a'`，没有自动转绝对路径；另一子 shell 把 `HOME` 设为末尾带斜杠的目录后，`~/a` 展开成含双斜杠的路径（等于 `$HOME/a` 但不等于去掉双斜杠的路径）——Bash 只做字符串前缀替换，不补绝对化也不清理重复斜杠。

标识符形参与文本重定向 `equals_form_args_need_valid_identifier=true` 和 `heredoc_literal_vs_herestring_tilde=true` 修正「只有赋值语句才展开」的狭隘理解。`show1` 函数只回显第一个实参：传 a=~/b 得到 'a=' 加 `$HOME/b`，传 A_B_C=~/b:~/c 连冒号后的波浪号也展开，说明函数实参位置同样做波浪号展开（外部命令如 printf 实参同理）；但传 a-b=~/b（连字符）、1x=~/b（数字开头）或 x:y=~/b（冒号在等号前）时全部保留完整字面文本。这精确对应 Bash 词法里 `assignment()` 的判定：词首必须是合法标识符紧跟 = 才套用赋值 RHS 展开规则。heredoc/here-string 对照里不带引号终止符的 heredoc 正文写 `~/`，捕获结果仍是字面 `'~/'`（heredoc 正文不做波浪号展开），但同一 heredoc 里的 `$HOME/x` 正常做了参数展开得到 `$HOME/x`；而 `read -r l1 <<< ~` 的 here-string 词 `~` 作为命令词被展开，读进 `l1` 的值等于 `$HOME`。

展开顺序与混排 `brace_then_tilde_and_mixed_array=true`、`mixed_colon_quotes_and_cd_minus_set=true`、`tilde_tracks_home_plus_tracks_pwd=true` 收官。花括号先于波浪号展开：`set -- {~,~/b}` 后参数数为 2，第 1 个等于 `$HOME`、第 2 个等于 `$HOME/b`；混合数组 `arr2` 放 `~`、`~+`、`~-` 和单引号 `'~/'` 共 4 项，前三项分别等于 `$HOME`、`$PWD`、`$OLDPWD`，末项保留字面 `'~/'`。混排测试里 `pl` 的 RHS 让未引号 `~/bin`、双引号内 `"~/raw"` 和未引号 `~+/tools` 用冒号连接：结果等于 `$HOME/bin` 加字面 `~/raw` 再加 `$PWD/tools`——只有引号外的波浪号展开；另一组 `pq` 把三段 `~`（引号、裸、引号外的排列）拼出的结果是 `$HOME` 加字面 `~` 再加 `$HOME`。该项还验证 `OLDPWD` 已设时 `cd -` 成功退出（stdout 文件非空、stderr 空），与基础项 `OLDPWD` 未设时失败形成闭环。最后子 shell 在 `cd` 进子目录后验证 `t_before` 与 `t_in_sub`（两次裸 `~`）都等于原 `$HOME`，而 `tp_in_sub`（`~+`）等于新 `$PWD` 且不等于 `$HOME`，嵌套子 shell 的 `~+` 也等于当时 `$PWD`，确认家目录锚点与逻辑目录锚点各司其职。

## 注意事项与适用边界

- Bash 波浪号展开失败大多静默保留字面原文而不写 stderr（如 `~typo_user`、`OLDPWD` 未设的 `~-`）：拼接用户输入做路径前，务必判断展开结果是否仍以字面 `~` 开头并主动报错，避免在当前目录误建 `~xxx` 相对目录。
- 给含空格的目录路径加引号时把 `~` 写在引号外（如 `~/"my dir"`）：双引号包住 `~` 本身会抑制展开变成相对字面路径；数组元素里的 `:~/x` 不属于标量赋值 RHS，冒号后不会展开。
- 波浪号展开替换的是变量原值而不规范化路径：`HOME` 设成相对路径会让 `~` 变成相对路径，`HOME` 带尾部斜杠会产生双斜杠；依赖 `~+` 时注意它取逻辑 `$PWD`，`PWD` 被 unset 时同样退回字面 `~+`。
- 普通命令参数里只有「合法标识符 + `=`」形态的词才在 `=`/`:` 后展开波浪号（如 `a=~/x` 会展开而 `a-b=~/x` 不展开）：跨 Bash 脚本写路径参数建议直接用 `~/x` 词首形式或先赋给变量再引用，避免依赖实参是否形似赋值的差异。

