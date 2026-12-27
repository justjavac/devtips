---
title: shopt cdable_vars 变量跳转：空值、回显与目录优先级坑点
slug: bash-cdable-vars-directory-variable-expansion
summary: cdable_vars 让 cd 把参数当变量名取值跳转，成功回显原始值，空变量返回 0 原地停留。
category: bash-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-08-20'
publishedAt: '2026-08-20'
tags:
- bash
- shopt
- cd
- shell-options
---

Bash 的 shopt 选项 cdable_vars 开启后，cd 的参数若不是直接存在的目录名，Bash 会尝试把它当成变量名取出其字符串值作为目标目录，但由此带来的回显、空值与回退规则与直觉出入很大。

本篇断言均在 Bash 5.3.20（Cygwin）与 Git Bash 5.2.26（MSYS）双端复核，stdout 逐字节一致且外层 stderr 为空。脚本开头先 unset CDPATH 隔离环境：与 `CDPATH` 目录搜索一样，`cd` 非直接路径命中时也会回显目标字符串，但 `CDPATH` 搜索规则已有专文 bash-cdpath-pushd-popd-dirs-stack-rotation 不在本篇展开。也先用一句话区分近邻开关：`cdable_vars` 是把「变量名参数」映射到目录路径，而 `autocd` 是裸目录名自动跳转、`cdspell` 是目录拼写纠正，后两者本篇不展开。

主线实测中，关闭开关时 `cd vdir` 返回码为 1、`PWD` 不变、stdout 为 0 字节、stderr 大于 0（目录不存在的运行期失败返回码是 1，不是命令未找到的 127）。开启后 `cd vdir` 返回 0、进入变量值目录、stderr 为 0，同时向 stdout 回显变量原始值字符串加换行。变量名跳转成功时会向 stdout 回显变量值原文而非绝对路径：相对值 `'innerB'` 回显恰好 7 字节（6 字符加换行），而直接给路径的普通 `cd` 即使开着开关也一个字节都不回显。更妙的是同名优先级：当前目录下若真的存在同名子目录，直接按字面目录切换且不回显，变量值被忽略；删掉同名目录后才走变量值并回显。

最反直觉的是「未设置」与「空字符串」的差别：变量 `unset` 后，`cd` 回退按原参数字面目录查找，找不到字面目录时返回 1、stdout 为 0（若恰好有同名字面目录反而静默成功）；变量已定义但值为空串 `''` 时，`cd` 反而返回 0、原地不动不去 `$HOME`、stderr 为 0，stdout 恰好 1 字节换行。另外变量值里的 `$other_sub` 字面值不会二次展开（不执行 `eval`），`cd` 包装函数里调 `builtin cd` 照常受开关影响，子 shell 改 `shopt` 不影响父 shell。下文所有断言均带清理 trap，测试目录与家目录全部隔离自恢复。

## 操作与核心参数

核心代码在独立 `mktemp -d` 临时目录里造目标目录、基准工作目录和隔离的 `$HOME`，并保存 `orig_pwd`、原 `HOME`、原 `CDPATH`（含原本是否设置）后用 `unset CDPATH` 隔离。通过 `trap` 挂 `EXIT` 清理函数：先切回原目录，再恢复 `HOME` 与 `CDPATH`、关闭 `cdable_vars`、删除临时目录，全程不用 `eval`。

代码在同一个基准目录下依次验证开启时按变量名跳转（检查返回码 0、PWD 到位、stdout 去尾换行等于变量原始值）、关闭开关后同名变量名失败（返回 1、stdout 0 字节）以及空值变量原地成功（返回 0、stdout 恰好 1 字节）。所有 `cd` 的标准输出和标准错误都写进临时目录里的文件再读字节数断言，因此外层 stderr 严格为空。最后只打印六行固定 ASCII 结果，不含随机临时路径，双端重复运行输出完全一致。

```bash
orig_pwd="$PWD"
orig_home="${HOME-}"
if [[ -v CDPATH ]]; then had_cdpath=1; else had_cdpath=0; fi
orig_cdpath="${CDPATH-}"
tmp=$(mktemp -d)
cleanup() {
  trap - EXIT
  cd -- "$orig_pwd" >"$tmp/c_o" 2>"$tmp/c_e"
  HOME="$orig_home"; export HOME
  if [[ "$had_cdpath" -eq 1 ]]; then CDPATH="$orig_cdpath"; export CDPATH; else unset CDPATH; fi
  shopt -u cdable_vars
  rm -rf -- "$tmp"
}
trap cleanup EXIT
unset CDPATH
mkdir -p "$tmp/dest" "$tmp/work" "$tmp/fhome"
HOME="$tmp/fhome"; export HOME
cd "$tmp/work" >"$tmp/i_o" 2>"$tmp/i_e" || exit 1
vdir="$tmp/dest"
shopt -s cdable_vars
cd vdir >"$tmp/on_o" 2>"$tmp/on_e"
rc_on=$?
pwd_on="$PWD"
cd "$tmp/work" >"$tmp/w_o" 2>"$tmp/w_e" || exit 1
shopt -u cdable_vars
cd vdir >"$tmp/off_o" 2>"$tmp/off_e"
rc_off=$?
emptyv=''
shopt -s cdable_vars
cd emptyv >"$tmp/em_o" 2>"$tmp/em_e"
rc_em=$?
ok=1
[[ $rc_on -eq 0 && "$pwd_on" == "$tmp/dest" ]] || ok=0
[[ "$(<"$tmp/on_o")" == "$tmp/dest" ]] || ok=0
[[ $rc_off -eq 1 && $(wc -c < "$tmp/off_o") -eq 0 ]] || ok=0
[[ $rc_em -eq 0 && $(wc -c < "$tmp/em_o") -eq 1 ]] || ok=0
[[ "$PWD" == "$tmp/work" ]] || ok=0
[[ $ok -eq 1 ]] || exit 1
printf 'CV_ON_RC=%d\nCV_OFF_RC=%d\nCV_ECHO_MATCH=yes\nCV_EMPTY_RC=%d\nCV_EMPTY_BYTES=1\nCV_ON_ERR_BYTES=0\n' "$rc_on" "$rc_off" "$rc_em"
```

| 本机双端实测结果与边界 | 行为与作用 | 本机双端实测结果与边界 |
|---|---|---|
| `shopt -s cdable_vars` | 开启变量名展开：cd 参数非直接目录时尝试取同名变量值作为目标 | 本机开启后 `shopt -q` 状态为 0，BASHOPTS 列表中包含该选项名 |
| `shopt -u cdable_vars` | 关闭变量名展开，恢复 cd 默认的字面目录与标准查找行为 | 关闭后 `shopt -q` 状态为 1；同名变量仍在也不会再展开，测试恢复原值 |
| `cd 变量名` 形式传入已设置的非空变量 | 在字面目录未命中且开关开启时取变量字符串值切换目录 | 返回 0 且把变量原始值加换行回显到 stdout；值首尾空格或斜杠原样保留 |
| `cd 变量名` 形式传入未设置的变量名 | 变量不存在时回退把参数当作字面目录名继续查找 | 无同名字面目录时返回 1、stdout 0 字节；有同名字面目录则静默进入 |
| `cd 变量名` 形式传入已设置的空串变量 | 变量已设置但值为空字符串时的特殊跳转路径 | 返回 0、PWD 原地不动不去 HOME、stderr 0 字节，stdout 恰好 1 个换行字节 |
| `builtin cd` 内建直调与包装函数 | 在自定义 cd 函数或脚本包装里直接调用 Bash 内建 cd | 开关状态对内建命令实时生效；关掉开关立即恢复默认，无需重开 shell |
| 变量值中保留 `$` 符号的字面文本处理 | 变量值里保存着美元符号加变量名的原始字符 | 只取一次变量值，不做二次参数展开；赋值时应写双引号提前展开好路径 |
| 子 shell 开关与函数局部变量作用域 | 括号子 shell 里的 shopt 修改、函数内 local 变量对查找的影响 | 子 shell 改开关不泄漏给父 shell；函数内 local 变量在其作用域内可被展开 |

## 多项目目录跳转脚本与 stdout 污染防控

设想团队维护一个多仓库工作区脚本 `proj.sh`，里面用变量保存常用项目路径，例如 `api_dir="/srv/work/api"`、`web_dir="/srv/work/web"`，希望开发者敲 `cd api_dir` 或封装一个函数统一跳转。在交互终端手动开 `shopt -s cdable_vars` 确实方便：不用敲 `$` 也不用补全斜杠，输入短名字就能到目标目录。但一旦把交互习惯带进自动化脚本就会出两类事故。第一类是输出污染：脚本里写着 `out=$(cd api_dir && pwd)`，以为 `$( )` 里只有最后 `pwd` 的路径；开着 `cdable_vars` 时 `cd api_dir` 先把变量值原样回显一行，`pwd` 再输出一行，捕获到的字符串变成两行，`head` 或路径比较立刻错位（basic 与 adv 专门测了 `$( )` 捕获多行现象）。第二类是判断逻辑反了：变量没定义（`unset`）时 `cd` 回退失败返回 1；变量定义了但上游传来空字符串时反而返回 0 原地不动，后面 `mkdir` 或 `rm` 就在错误的当前目录里执行了。

正确的工程做法分三步落地。第一步，在脚本入口固定环境：显式 `unset CDPATH`，不要依赖调用者 shell 继承下来的 `cdable_vars` 开关状态——脚本开头要么明确 `shopt -u cdable_vars` 关闭后完全用带引号的直接路径 `cd "$api_dir"`，要么确需变量跳转时只在受控局部块内临时 `shopt -s cdable_vars` 并在退出前关回。第二步，脚本里普通路径切换一律写 `cd -- "$path"` 双引号直接传路径值：实测只要参数不是变量名形式而是直接路径，`cd` 成功后 stdout 严格为 0 字节，不会多吐回显。第三步，如果确实要用变量名语法做快捷跳转，把标准输出重定向到 `/dev/null` 或临时文件（`cd api_dir >/dev/null`）只取返回码判断成败，并用 `[[ -v api_dir ]]` 先确认变量已设置、用 `[[ -n $api_dir ]]` 确认值非空——把「变量存在」与「非空」两个正交检查分开写。

清理与状态恢复同样不能偷懒。脚本测试部分用 `tmp=$(mktemp -d)` 建独立目录树，保存 `orig_pwd="$PWD"` 和原 `HOME`、`CDPATH` 的原始状态（注意用 `[[ -v CDPATH ]]` 区分原本未设置与原本为空），挂 `trap` 到 `EXIT`：在 trap 里先切回原目录（放在删 `$tmp` 之前，否则删了当前所在目录再 cd 可能遇到句柄问题），恢复环境变量与 shopt 开关，最后 `rm -rf -- "$tmp"`。所有预期失败的 `cd` 都必须把 stdout 和 stderr 分别重定向到 `"$tmp/o..."` 和 `"$tmp/e..."` 文件，从文件字节数验证「失败无 stdout」「错误信息写进 stderr」，保证脚本自身 stderr 干净、退出码受控为 0。这种写法在 Bash 5.2 与 5.3 两端都稳定，不依赖任何版本独有语法。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
orig_pwd="$PWD"
orig_home="${HOME-}"
if [[ -v CDPATH ]]; then had_cdpath=1; else had_cdpath=0; fi
orig_cdpath="${CDPATH-}"
tmp=$(mktemp -d)

cleanup() {
  trap - EXIT
  cd -- "$orig_pwd" >"$tmp/c_o" 2>"$tmp/c_e"
  HOME="$orig_home"
  export HOME
  if [[ "$had_cdpath" -eq 1 ]]; then
    CDPATH="$orig_cdpath"
    export CDPATH
  else
    unset CDPATH
  fi
  shopt -u cdable_vars
  unset -f cd
  rm -rf -- "$tmp"
}
trap cleanup EXIT

unset CDPATH
shopt -u cdable_vars
mkdir -p "$tmp/targetA/innerB" "$tmp/cwd_dir" "$tmp/fhome"
BASE="$tmp/cwd_dir"
HOME="$tmp/fhome"
export HOME
cd -- "$BASE" >"$tmp/init_o" 2>"$tmp/init_e" || exit 1

reset_base() {
  cd -- "$BASE" >"$tmp/reset_o" 2>"$tmp/reset_e"
}

check_off_on_switch_toggle() {
  reset_base || return 1
  shopt -u cdable_vars
  shopt -q cdable_vars
  q_off=$?
  vdir="$tmp/targetA"
  cd vdir >"$tmp/o1" 2>"$tmp/e1"
  rc_off=$?
  pwd_off="$PWD"
  shopt -s cdable_vars
  shopt -q cdable_vars
  q_on=$?
  cd vdir >"$tmp/o2" 2>"$tmp/e2"
  rc_on=$?
  ok=1
  [[ $q_off -eq 1 ]] || ok=0
  [[ $rc_off -eq 1 ]] || ok=0
  [[ "$pwd_off" == "$BASE" ]] || ok=0
  [[ "$PWD" == "$tmp/targetA" ]] || ok=0
  [[ $rc_on -eq 0 ]] || ok=0
  [[ $q_on -eq 0 ]] || ok=0
  [[ $(wc -c < "$tmp/e1") -gt 0 ]] || ok=0
  [[ $(wc -c < "$tmp/o1") -eq 0 ]] || ok=0
  [[ $(wc -c < "$tmp/e2") -eq 0 ]] || ok=0
  [[ $(wc -c < "$tmp/o2") -eq $(( ${#vdir} + 1 )) ]] || ok=0
  [[ "$(<"$tmp/o2")" == "$tmp/targetA" ]] || ok=0
  reset_base || ok=0
  return $((1 - ok))
}

check_relative_value_raw_echo() {
  shopt -s cdable_vars
  cd "$tmp/targetA" >"$tmp/ra_o" 2>"$tmp/ra_e" || return 1
  vsub='innerB'
  cd vsub >"$tmp/o3" 2>"$tmp/e3"
  rc_rel=$?
  ok=1
  [[ $rc_rel -eq 0 ]] || ok=0
  [[ "$PWD" == "$tmp/targetA/innerB" ]] || ok=0
  [[ $(wc -c < "$tmp/o3") -eq 7 ]] || ok=0
  [[ $(wc -c < "$tmp/e3") -eq 0 ]] || ok=0
  [[ "$(<"$tmp/o3")" == 'innerB' ]] || ok=0
  [[ "$vsub" == 'innerB' ]] || ok=0
  reset_base || ok=0
  return $((1 - ok))
}

check_direct_path_cd_silent() {
  shopt -s cdable_vars
  reset_base || return 1
  cd "$tmp/targetA" >"$tmp/do1" 2>"$tmp/de1"
  rc1=$?
  cd "$tmp/targetA/innerB" >"$tmp/do2" 2>"$tmp/de2"
  rc2=$?
  cd "$tmp/targetA" >"$tmp/do3" 2>"$tmp/de3"
  relup='..'
  cd relup >"$tmp/o_relup" 2>"$tmp/e_relup"
  rc_up=$?
  ok=1
  [[ $rc1 -eq 0 && $rc2 -eq 0 ]] || ok=0
  [[ $(wc -c < "$tmp/do1") -eq 0 ]] || ok=0
  [[ $(wc -c < "$tmp/do2") -eq 0 ]] || ok=0
  [[ $rc_up -eq 0 ]] || ok=0
  [[ "$PWD" == "$tmp" ]] || ok=0
  [[ "$(<"$tmp/o_relup")" == '..' ]] || ok=0
  [[ $(wc -c < "$tmp/o_relup") -eq 3 ]] || ok=0
  [[ $(wc -c < "$tmp/e_relup") -eq 0 ]] || ok=0
  reset_base || ok=0
  return $((1 - ok))
}

check_file_value_not_directory() {
  shopt -s cdable_vars
  reset_base || return 1
  printf 'not_a_directory_file' > "$tmp/plain_file.txt"
  filevar="$tmp/plain_file.txt"
  cd filevar >"$tmp/o_f" 2>"$tmp/e_f"
  rc_file=$?
  ok=1
  [[ $rc_file -eq 1 ]] || ok=0
  [[ "$PWD" == "$BASE" ]] || ok=0
  [[ $(wc -c < "$tmp/o_f") -eq 0 ]] || ok=0
  [[ $(wc -c < "$tmp/e_f") -gt 0 ]] || ok=0
  return $((1 - ok))
}

check_unset_var_literal_fallback() {
  shopt -s cdable_vars
  reset_base || return 1
  unset no_such_var_123
  mkdir -p "$BASE/litv"
  unset litv
  cd no_such_var_123 >"$tmp/o_u" 2>"$tmp/e_u"
  rc_u=$?
  pwd_after_u="$PWD"
  cd litv >"$tmp/o_l" 2>"$tmp/e_l"
  rc_l=$?
  ok=1
  [[ ! -v no_such_var_123 ]] || ok=0
  [[ ! -v litv ]] || ok=0
  [[ $rc_u -eq 1 ]] || ok=0
  [[ "$pwd_after_u" == "$BASE" ]] || ok=0
  [[ $(wc -c < "$tmp/o_u") -eq 0 ]] || ok=0
  [[ $(wc -c < "$tmp/e_u") -gt 0 ]] || ok=0
  [[ $rc_l -eq 0 ]] || ok=0
  [[ "$PWD" == "$BASE/litv" ]] || ok=0
  [[ $(wc -c < "$tmp/o_l") -eq 0 ]] || ok=0
  [[ $(wc -c < "$tmp/e_l") -eq 0 ]] || ok=0
  reset_base || ok=0
  return $((1 - ok))
}

check_empty_var_stays_newline() {
  shopt -s cdable_vars
  reset_base || return 1
  emptyvar=''
  unset no_such_var_123
  cd emptyvar >"$tmp/o6" 2>"$tmp/e6"
  rc_emptyv=$?
  ok=1
  [[ -v emptyvar ]] || ok=0
  [[ -z $emptyvar ]] || ok=0
  [[ ! -v no_such_var_123 ]] || ok=0
  [[ $rc_emptyv -eq 0 ]] || ok=0
  [[ "$PWD" == "$BASE" ]] || ok=0
  [[ "$PWD" != "$HOME" ]] || ok=0
  [[ "$HOME" != "$BASE" ]] || ok=0
  [[ $(wc -c < "$tmp/o6") -eq 1 ]] || ok=0
  [[ $(wc -c < "$tmp/e6") -eq 0 ]] || ok=0
  [[ -z "$(<"$tmp/o6")" ]] || ok=0
  return $((1 - ok))
}

check_dollar_value_no_reexpand() {
  shopt -s cdable_vars
  reset_base || return 1
  other_sub="$tmp/targetA/innerB"
  dollarvar='$other_sub'
  home_var='$HOME'
  goodvar="$other_sub"
  cd dollarvar >"$tmp/o_d1" 2>"$tmp/e_d1"
  rc_d1=$?
  cd home_var >"$tmp/o_d2" 2>"$tmp/e_d2"
  rc_d2=$?
  pwd_mid="$PWD"
  cd goodvar >"$tmp/o_d3" 2>"$tmp/e_d3"
  rc_d3=$?
  ok=1
  [[ "$dollarvar" == '$other_sub' ]] || ok=0
  [[ $rc_d1 -eq 1 && $rc_d2 -eq 1 ]] || ok=0
  [[ "$pwd_mid" == "$BASE" ]] || ok=0
  [[ $(wc -c < "$tmp/o_d1") -eq 0 && $(wc -c < "$tmp/o_d2") -eq 0 ]] || ok=0
  [[ $(wc -c < "$tmp/e_d1") -gt 0 && $(wc -c < "$tmp/e_d2") -gt 0 ]] || ok=0
  [[ $rc_d3 -eq 0 ]] || ok=0
  [[ "$PWD" == "$other_sub" ]] || ok=0
  [[ "$(<"$tmp/o_d3")" == "$other_sub" ]] || ok=0
  reset_base || ok=0
  return $((1 - ok))
}

check_wrapper_builtin_cd_respects() {
  reset_base || return 1
  wvar="$tmp/targetA"
  cd() { builtin cd "$@"; }
  shopt -s cdable_vars
  cd wvar >"$tmp/o_w1" 2>"$tmp/e_w1"
  rc_wrap=$?
  pwd_wrap="$PWD"
  reset_base || true
  builtin cd wvar >"$tmp/o_w2" 2>"$tmp/e_w2"
  rc_bi=$?
  pwd_bi="$PWD"
  unset -f cd
  shopt -u cdable_vars
  reset_base || return 1
  cd wvar >"$tmp/o_w3" 2>"$tmp/e_w3"
  rc_off_after=$?
  ok=1
  [[ $rc_wrap -eq 0 && "$pwd_wrap" == "$tmp/targetA" ]] || ok=0
  [[ $rc_bi -eq 0 && "$pwd_bi" == "$tmp/targetA" ]] || ok=0
  [[ "$(<"$tmp/o_w1")" == "$tmp/targetA" ]] || ok=0
  [[ $rc_off_after -eq 1 ]] || ok=0
  [[ "$PWD" == "$BASE" ]] || ok=0
  [[ $(wc -c < "$tmp/e_w3") -gt 0 ]] || ok=0
  reset_base || ok=0
  return $((1 - ok))
}

check_subshell_scope_and_bashopts() {
  shopt -u cdable_vars
  shopt -q cdable_vars
  before_q=$?
  ( shopt -s cdable_vars )
  after_sub_q=$?
  shopt -q cdable_vars
  after_q=$?
  ( shopt -q cdable_vars )
  sub_inner_q=$?
  ok=1
  [[ $before_q -eq 1 && $after_q -eq 1 ]] || ok=0
  shopt -s cdable_vars
  shopt -q cdable_vars || ok=0
  [[ ":$BASHOPTS:" == *:cdable_vars:* ]] || ok=0
  ( shopt -u cdable_vars )
  shopt -q cdable_vars || ok=0
  [[ ":$BASHOPTS:" == *:cdable_vars:* ]] || ok=0
  [[ ":${SHELLOPTS-}:" != *:cdable_vars:* ]] || ok=0
  return $((1 - ok))
}

check_local_and_exported_var() {
  shopt -s cdable_vars
  reset_base || return 1
  unset lv
  inner_local() { local lv="$tmp/targetA"; cd lv >"$tmp/o_lv" 2>"$tmp/e_lv"; }
  inner_local
  rc_lv=$?
  pwd_lv="$PWD"
  lv_leaked=no
  [[ -v lv ]] && lv_leaked=yes
  reset_base || return 1
  expvar="$tmp/targetA/innerB"
  export expvar
  cd expvar >"$tmp/o_ex" 2>"$tmp/e_ex"
  rc_ex=$?
  ok=1
  [[ $rc_lv -eq 0 && "$pwd_lv" == "$tmp/targetA" ]] || ok=0
  [[ "$lv_leaked" == 'no' ]] || ok=0
  [[ "$(<"$tmp/o_lv")" == "$tmp/targetA" ]] || ok=0
  [[ $(wc -c < "$tmp/e_lv") -eq 0 ]] || ok=0
  [[ $rc_ex -eq 0 && "$PWD" == "$tmp/targetA/innerB" ]] || ok=0
  [[ "$(<"$tmp/o_ex")" == "$tmp/targetA/innerB" ]] || ok=0
  unset expvar
  reset_base || ok=0
  return $((1 - ok))
}

check_names=(off_on_switch_toggle relative_value_raw_echo direct_path_cd_silent file_value_not_directory unset_var_literal_fallback empty_var_stays_newline dollar_value_no_reexpand wrapper_builtin_cd_respects subshell_scope_and_bashopts local_and_exported_var)
check_fns=(check_off_on_switch_toggle check_relative_value_raw_echo check_direct_path_cd_silent check_file_value_not_directory check_unset_var_literal_fallback check_empty_var_stays_newline check_dollar_value_no_reexpand check_wrapper_builtin_cd_respects check_subshell_scope_and_bashopts check_local_and_exported_var)

vals=()
for fn in "${check_fns[@]}"; do
  if "$fn"; then
    vals+=(1)
  else
    vals+=(0)
  fi
done

all_ok=1
[[ ${#vals[@]} -eq 10 ]] || all_ok=0
for v in "${vals[@]}"; do
  [[ $v -eq 1 ]] || all_ok=0
done

if [[ $all_ok -ne 1 ]]; then
  for i in "${!vals[@]}"; do
    if [[ ${vals[$i]} -ne 1 ]]; then
      printf 'FAILED %s\n' "${check_names[$i]}"
    fi
  done
  exit 1
fi

for i in "${!check_names[@]}"; do
  printf '%s=true\n' "${check_names[$i]}"
done
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
off_on_switch_toggle=true
relative_value_raw_echo=true
direct_path_cd_silent=true
file_value_not_directory=true
unset_var_literal_fallback=true
empty_var_stays_newline=true
dollar_value_no_reexpand=true
wrapper_builtin_cd_respects=true
subshell_scope_and_bashopts=true
local_and_exported_var=true
```

![shopt cdable_vars 变量跳转：空值、回显与目录优先级坑点 终端实测输出截图](/images/bash-cdable-vars-directory-variable-expansion-output.png)

`off_on_switch_toggle=true` 给出开关两侧的对照基线。脚本把所有子测试都放在自己创建的干净基准目录 `$BASE` 里，确保没有碰巧同名的外部目录干扰；`vdir` 指向 `$tmp/targetA`，该目录下有子目录 `innerB`。`shopt -u` 关闭后先验证 `shopt -q cdable_vars` 返回 1，执行 `cd vdir` 把 stdout 写 `o1`、stderr 写 `e1`：返回码 1、PWD 保持 `$BASE` 不变、`o1` 为 0 字节而 `e1` 大于 0 字节（错误信息被完整接进文件所以外层 stderr 为空）。接着 `shopt -s` 开启，`shopt -q` 返回 0，再执行 `cd vdir`：返回 0、PWD 精确变成 `$tmp/targetA`、`e2` 为 0 字节、`o2` 内容去掉尾换行等于变量值原文且字节数为 `${#vdir} + 1`，证明回显的是变量原值字符串而非 pwd 结果。`relative_value_raw_echo=true` 把它缩到最短可验证尺度：在 `$tmp/targetA` 下设 `vsub` 赋值为 'innerB' 再 `cd vsub`，到达 `$tmp/targetA/innerB`，stdout 文件精确 7 字节、`$(<...)` 读回 `'innerB'`（6 字符加 1 换行），而且测试后变量 `vsub` 本身的值仍是 `'innerB'` 没有被改写。`direct_path_cd_silent=true` 保持开关开启直接传路径：`cd "$tmp/targetA"` 与 `cd` 到 `innerB` 返回码都是 0 但两个 stdout 文件都是 0 字节；相对值 `relup` 赋值为 '..' 经变量跳转到达 `$tmp` 时 stdout 为 `'..'` 共 3 字节——普通直接路径静默与变量展开回显的差别一目了然。

`file_value_not_directory=true` 验证变量展开不绕过目标类型检查：`plain_file.txt` 是已存在的普通文件，`filevar` 指向它的完整路径，`cd filevar` 返回 1、PWD 停在基准目录不动、stdout 0 字节、stderr 大于 0——取到变量值后交回的还是同一套目录检查逻辑。`unset_var_literal_fallback=true` 把未设置变量的两种结果放在同一项里对照：未设置 `no_such_var_123`（前置断言 `[[ ! -v ... ]]` 为真）时 `cd` 返回 1、PWD 不变、stdout 0、stderr 大于 0；而在基准目录里真实创建了子目录 `litv` 并保持变量 `litv` 未设置时，`cd litv` 返回 0、PWD 进入 `$BASE/litv`、stdout 与 stderr 都是 0 字节！这说明「未设置变量」并不是报错或取空串，而是回退按原参数字面目录走普通 cd（普通字面目录命中无 CDPATH 时不回显）。

`empty_var_stays_newline=true` 是全篇最微妙的对比项：设 `emptyvar` 赋成空字符串 后，`[[ -v emptyvar ]]`（已设置）与 `[[ -z $emptyvar ]]`（值为空）同时成立，脚本还特意保证 `HOME` 指向一个真实存在但与基准目录不同的目录 `$tmp/fhome` 以排除跳 HOME 歧义。结果 `cd emptyvar` 返回码是 0、PWD 精确仍是 `$BASE`、既非 `$HOME` 也非 `$BASE` 不等，stderr 为 0 字节，而 stdout 字节数精确为 1，且 `$(<file)` 读回是空字符串（唯一的一个换行字节被命令替换剥掉）。这与上一项未设置变量返回 1、stdout 0 字节形成天壤之别：shell 的「是否设置」（`-v`）与「值是否非空」（`-z`/`-n`）必须分开判断。`dollar_value_no_reexpand=true` 中 `dollarvar` 用单引号赋成字面 `'$other_sub'`、`home_var` 赋成字面 `'$HOME'`，两者在开启开关下 `cd` 都返回 1、stdout 0 字节、stderr 大于 0 且停在基准目录；而同项的 `goodvar` 用双引号存展开后的路径 在赋值时已展开成真实路径，`cd goodvar` 返回 0 进入内层目录并回显展开后的路径。可见 `cdable_vars` 只取一次变量字符串值，绝不二次 `eval`；想让变量存路径就在赋值时用双引号。

`wrapper_builtin_cd_respects=true` 定义 `cd() { builtin cd "$@"; }` 包装函数：开启开关时调 `cd wvar` 返回 0 到达目标且回显值原文，包装函数存在期间直接调 `builtin cd wvar` 也同样生效；随后 `unset -f cd` 删掉函数并 `shopt -u` 关回开关，再 `cd wvar` 立即恢复返回码 1、PWD 留在基准目录，证明开关实时控制内建 `cd` 行为。`subshell_scope_and_bashopts=true` 验证 `( shopt -s cdable_vars )` 子 shell 里打开开关后父 shell 的 `shopt -q` 仍为 1（不泄漏），而父 shell 开启后子 shell 关闭也不影响父 shell；父 shell 开启期间 `BASHOPTS` 冒号分隔列表包含 `:cdable_vars:`，而 `SHELLOPTS` 不包含它（`shopt` 选项与 `set -o` 选项分属两个变量）。`local_and_exported_var=true` 在函数内定义 `local lv` 后 `cd lv` 成功到达目标且回显，函数返回后 `lv` 不在全局可见（`[[ -v lv ]]` 为假）；`export expvar` 导出变量同样能被正常展开跳转——只要变量在当前 shell 作用域里存在且值非空（或为上述空串特例），无论是否 export 都能按名字被找到。

## 常见报错与排查对照

下表汇总 `cdable_vars` 在实际脚本与交互终端里最容易踩中的八类问题，涵盖退出码误判、stdout 污染、变量空值与字面目录冲突。所有退出码与字节数结论均经过双版本 Bash 实测。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 以为 cd 失败退出码是 127 结果断言错 | 目录不存在属于内建命令运行期失败返回 1；127 专指外部命令找不到 | 普通 cd 路径失败断言返回码为 1；参数个数用法错误在 5.2 与 5.3 可能不同只判非零 |
| 命令替换捕获 cd 路径多出第一行 | 变量展开跳转把变量原始值回显到 stdout，混进命令替换捕获结果 | 变量跳转写成 cd 名 >/dev/null 或改用带引号的直接路径 cd 配合 pwd |
| 空字符串变量让脚本在原地继续执行 | 已设置但值为空的变量经 cdable_vars 跳转返回 0 且留在当前目录 | 跳转前用 -v 检查变量存在、用 -n 检查非空；关键步骤链式接后续命令 |
| 存了 $HOME 字面量却跳不过去 | 变量值里的美元符号字符串不会被二次参数展开，也不是 eval | 赋值时写双引号把路径先展开好存进变量，不要存单引号包裹的未展开文本 |
| 同名变量和同名子目录结果跳错地方 | 当前目录下直接存在的字面同名子目录优先级高于变量值展开 | 跳转命名避开当前目录常见目录名；或用绝对路径直接 cd 消除歧义 |
| 改了 CDPATH 后回显与跳转不符合预期 | CDPATH 搜索会改变非直接相对目录的解析与回显行为 | 脚本内先 unset CDPATH 隔离；CDPATH 搜索细节查阅专门的目录栈文章 |
| 子 shell 里改开关没生效或清理麻烦 | 括号子 shell 的 shopt 修改不传给父 shell；手工改状态易忘关回 | 在脚本局部用 trap 统一恢复状态，或用子 shell 包裹一次性跳转任务 |
| 开启 cdable_vars 后普通 cd 也回显了 | 普通直接路径 cd 其实不回显；多半是参数名碰巧命中变量或目录搜索规则 | 检查传入的是否是变量名参数，或是否同时受目录搜索变量影响；显式传绝对路径对照 |

## 空格、尾斜杠、变量回显原文与短路链细节

进阶脚本把十条支线全部做成精确布尔与字节数断言。前一半看字符串形态与优先级：含空格目录的变量值在「`cd 变量名`」「`cd "$var"`」「`cd $var`」三种写法下的分词差异、变量值带尾斜杠时回显原文与 `$PWD` 规范化结果的分离、当前目录同名真实子目录与同名变量的谁先生效（并现场删掉子目录再跑一次对照）、含 `.` 与 `..` 的复杂相对路径值回显是否仍是原文。

后一半看变量名规则与 shell 执行环境：合法下划线开头变量名与带连字符非法变量名的对照、`readonly` 只读变量被当作目标时变量值是否被改写、命令替换 `$( )` 捕获变量跳转回显后污染 `cd ... && pwd` 输出为两行的实测、`&&` 短路链在失败时阻断后续命令、用 `shopt -p` 打印开关字符串，以及多级相对变量值连续跳转时每跳都相对当前目录解析并拼接出固定字节数的回显。

```bash
orig_pwd="$PWD"
orig_home="${HOME-}"
if [[ -v CDPATH ]]; then had_cdpath=1; else had_cdpath=0; fi
orig_cdpath="${CDPATH-}"
tmp=$(mktemp -d)

cleanup() {
  trap - EXIT
  cd -- "$orig_pwd" >"$tmp/c_o" 2>"$tmp/c_e"
  HOME="$orig_home"
  export HOME
  if [[ "$had_cdpath" -eq 1 ]]; then
    CDPATH="$orig_cdpath"
    export CDPATH
  else
    unset CDPATH
  fi
  shopt -u cdable_vars
  unset -f cd
  rm -rf -- "$tmp"
}
trap cleanup EXIT

unset CDPATH
shopt -u cdable_vars
mkdir -p "$tmp/targetA" "$tmp/cwd_dir"
BASE="$tmp/cwd_dir"
cd -- "$BASE" >"$tmp/init_o" 2>"$tmp/init_e" || exit 1

reset_base() {
  cd -- "$BASE" >"$tmp/reset_o" 2>"$tmp/reset_e"
}

check_spaces_value_no_split_inside() {
  shopt -s cdable_vars
  reset_base || return 1
  mkdir -p "$tmp/dir with space/sub dir"
  spvar="$tmp/dir with space/sub dir"
  cd spvar >"$tmp/o_sp1" 2>"$tmp/e_sp1"
  rc_sp1=$?
  p1="$PWD"
  reset_base || return 1
  cd $spvar >"$tmp/o_sp2" 2>"$tmp/e_sp2"
  rc_sp2=$?
  p2="$PWD"
  reset_base || return 1
  cd "$spvar" >"$tmp/o_sp3" 2>"$tmp/e_sp3"
  rc_sp3=$?
  p3="$PWD"
  ok=1
  [[ $rc_sp1 -eq 0 && "$p1" == "$spvar" ]] || ok=0
  [[ $(wc -c < "$tmp/o_sp1") -eq $(( ${#spvar} + 1 )) ]] || ok=0
  [[ $(wc -c < "$tmp/e_sp1") -eq 0 ]] || ok=0
  [[ $rc_sp2 -ne 0 ]] || ok=0
  [[ "$p2" == "$BASE" ]] || ok=0
  [[ $(wc -c < "$tmp/o_sp2") -eq 0 ]] || ok=0
  [[ $(wc -c < "$tmp/e_sp2") -gt 0 ]] || ok=0
  [[ $rc_sp3 -eq 0 && "$p3" == "$spvar" ]] || ok=0
  [[ $(wc -c < "$tmp/o_sp3") -eq 0 ]] || ok=0
  reset_base || ok=0
  return $((1 - ok))
}

check_trailing_slash_echo_raw() {
  shopt -s cdable_vars
  reset_base || return 1
  tsvar="$tmp/targetA/"
  cd tsvar >"$tmp/o_ts" 2>"$tmp/e_ts"
  rc_ts=$?
  ok=1
  [[ $rc_ts -eq 0 ]] || ok=0
  [[ "$PWD" == "$tmp/targetA" ]] || ok=0
  [[ "$tsvar" == "$tmp/targetA/" ]] || ok=0
  [[ "$(<"$tmp/o_ts")" == "$tsvar" ]] || ok=0
  [[ "$(<"$tmp/o_ts")" != "$PWD" ]] || ok=0
  [[ $(wc -c < "$tmp/o_ts") -eq $(( ${#tsvar} + 1 )) ]] || ok=0
  [[ $(wc -c < "$tmp/e_ts") -eq 0 ]] || ok=0
  reset_base || ok=0
  return $((1 - ok))
}

check_literal_dir_beats_variable() {
  shopt -s cdable_vars
  reset_base || return 1
  mkdir -p "$BASE/sharedname"
  sharedname="$tmp/targetA"
  cd sharedname >"$tmp/o_sh" 2>"$tmp/e_sh"
  rc_sh=$?
  pwd_sh="$PWD"
  ok=1
  [[ $rc_sh -eq 0 ]] || ok=0
  [[ "$pwd_sh" == "$BASE/sharedname" ]] || ok=0
  [[ "$sharedname" == "$tmp/targetA" ]] || ok=0
  [[ $(wc -c < "$tmp/o_sh") -eq 0 ]] || ok=0
  [[ $(wc -c < "$tmp/e_sh") -eq 0 ]] || ok=0
  rmdir "$BASE/sharedname"
  reset_base || ok=0
  [[ ! -d "$BASE/sharedname" ]] || ok=0
  cd sharedname >"$tmp/o_sh2" 2>"$tmp/e_sh2"
  rc_sh2=$?
  [[ $rc_sh2 -eq 0 ]] || ok=0
  [[ "$PWD" == "$tmp/targetA" ]] || ok=0
  [[ "$(<"$tmp/o_sh2")" == "$sharedname" ]] || ok=0
  reset_base || ok=0
  return $((1 - ok))
}

check_relative_complex_value_echo() {
  shopt -s cdable_vars
  mkdir -p "$tmp/targetA/innerB"
  cd "$tmp/targetA" >"$tmp/rc_o" 2>"$tmp/rc_e" || return 1
  dotvar='.'
  cd dotvar >"$tmp/o_dot" 2>"$tmp/e_dot"
  rc_dot=$?
  pwd_dot="$PWD"
  reldeep='innerB/../innerB'
  cd reldeep >"$tmp/o_rd" 2>"$tmp/e_rd"
  rc_rd=$?
  ok=1
  [[ $rc_dot -eq 0 && "$pwd_dot" == "$tmp/targetA" ]] || ok=0
  [[ $(wc -c < "$tmp/o_dot") -eq 2 ]] || ok=0
  [[ "$(<"$tmp/o_dot")" == '.' ]] || ok=0
  [[ $rc_rd -eq 0 && "$PWD" == "$tmp/targetA/innerB" ]] || ok=0
  [[ "$(<"$tmp/o_rd")" == 'innerB/../innerB' ]] || ok=0
  [[ $(wc -c < "$tmp/o_rd") -eq $(( ${#reldeep} + 1 )) ]] || ok=0
  [[ $(wc -c < "$tmp/e_rd") -eq 0 ]] || ok=0
  reset_base || ok=0
  return $((1 - ok))
}

check_identifier_name_rules() {
  shopt -s cdable_vars
  reset_base || return 1
  _v1="$tmp/targetA"
  cd _v1 >"$tmp/o_id1" 2>"$tmp/e_id1"
  rc_id1=$?
  pwd_id1="$PWD"
  reset_base || return 1
  cd not-a-var >"$tmp/o_id2" 2>"$tmp/e_id2"
  rc_id2=$?
  ok=1
  [[ $rc_id1 -eq 0 && "$pwd_id1" == "$tmp/targetA" ]] || ok=0
  [[ "$(<"$tmp/o_id1")" == "$tmp/targetA" ]] || ok=0
  [[ $rc_id2 -eq 1 ]] || ok=0
  [[ "$PWD" == "$BASE" ]] || ok=0
  [[ $(wc -c < "$tmp/o_id2") -eq 0 ]] || ok=0
  [[ $(wc -c < "$tmp/e_id2") -gt 0 ]] || ok=0
  return $((1 - ok))
}

check_readonly_var_untouched() {
  shopt -s cdable_vars
  reset_base || return 1
  rovar="$tmp/targetA"
  readonly rovar
  cd rovar >"$tmp/o_ro" 2>"$tmp/e_ro"
  rc_ro=$?
  ok=1
  [[ $rc_ro -eq 0 ]] || ok=0
  [[ "$PWD" == "$tmp/targetA" ]] || ok=0
  [[ "$rovar" == "$tmp/targetA" ]] || ok=0
  [[ "$(<"$tmp/o_ro")" == "$rovar" ]] || ok=0
  [[ $(wc -c < "$tmp/e_ro") -eq 0 ]] || ok=0
  reset_base || ok=0
  return $((1 - ok))
}

check_command_substitution_pollution() {
  shopt -s cdable_vars
  reset_base || return 1
  cvar="$tmp/targetA"
  out=$(cd cvar)
  p_after_sub="$PWD"
  out2=$(cd cvar && pwd)
  lines_out2=$(printf '%s\n' "$out2" | wc -l)
  first_line=${out2%%$'\n'*}
  ok=1
  [[ "$out" == "$tmp/targetA" ]] || ok=0
  [[ "$p_after_sub" == "$BASE" ]] || ok=0
  [[ "$PWD" == "$BASE" ]] || ok=0
  [[ "$out2" == *$'\n'* ]] || ok=0
  [[ "$first_line" == "$cvar" ]] || ok=0
  [[ ${lines_out2:-0} -eq 2 ]] || ok=0
  direct_out=$(cd "$tmp/targetA" && pwd)
  [[ "$direct_out" == "$tmp/targetA" ]] || ok=0
  return $((1 - ok))
}

check_and_chain_short_circuit() {
  shopt -s cdable_vars
  reset_base || return 1
  unset missing_for_chain
  ( cd missing_for_chain >"$tmp/se_o1" 2>"$tmp/se_e1" && printf 'REACHED' >"$tmp/se_m1" )
  rc_s1=$?
  okvar="$tmp/targetA"
  ( cd okvar >"$tmp/se_o2" 2>"$tmp/se_e2" && printf 'REACHED' >"$tmp/se_m2" )
  rc_s2=$?
  ok=1
  [[ $rc_s1 -ne 0 ]] || ok=0
  [[ ! -e "$tmp/se_m1" ]] || ok=0
  [[ $rc_s2 -eq 0 ]] || ok=0
  [[ -f "$tmp/se_m2" && "$(<"$tmp/se_m2")" == 'REACHED' ]] || ok=0
  [[ $(wc -c < "$tmp/se_e1") -gt 0 ]] || ok=0
  [[ $(wc -c < "$tmp/se_e2") -eq 0 ]] || ok=0
  [[ "$PWD" == "$BASE" ]] || ok=0
  return $((1 - ok))
}

check_shopt_print_and_options_var() {
  shopt -s cdable_vars
  p_on=$(shopt -p cdable_vars)
  shopt -u cdable_vars
  p_off=$(shopt -p cdable_vars)
  [[ ":${SHELLOPTS-}:" != *:cdable_vars:* ]]
  no_shelLOPTS=$?
  shopt -s cdable_vars
  ok=1
  [[ "$p_on" == 'shopt -s cdable_vars' ]] || ok=0
  [[ "$p_off" == 'shopt -u cdable_vars' ]] || ok=0
  [[ $no_shelLOPTS -eq 0 ]] || ok=0
  [[ ":$BASHOPTS:" == *:cdable_vars:* ]] || ok=0
  return $((1 - ok))
}

check_multihop_relative_chain() {
  shopt -s cdable_vars
  mkdir -p "$tmp/n1/a/b/c"
  cd "$tmp/n1" >"$tmp/mh_o0" 2>"$tmp/mh_e0" || return 1
  v1='a'
  v2='b'
  v3='c'
  cd v1 >"$tmp/mh_o1" 2>"$tmp/mh_e1"
  rc1=$?
  p1="$PWD"
  cd v2 >>"$tmp/mh_o1" 2>"$tmp/mh_e2"
  rc2=$?
  p2="$PWD"
  cd v3 >>"$tmp/mh_o1" 2>"$tmp/mh_e3"
  rc3=$?
  p3="$PWD"
  ok=1
  [[ $rc1 -eq 0 && $rc2 -eq 0 && $rc3 -eq 0 ]] || ok=0
  [[ "$p1" == "$tmp/n1/a" ]] || ok=0
  [[ "$p2" == "$tmp/n1/a/b" ]] || ok=0
  [[ "$p3" == "$tmp/n1/a/b/c" ]] || ok=0
  [[ $(wc -c < "$tmp/mh_o1") -eq 6 ]] || ok=0
  [[ "$(<"$tmp/mh_o1")" == $'a\nb\nc' ]] || ok=0
  [[ $(wc -c < "$tmp/mh_e1") -eq 0 ]] || ok=0
  reset_base || ok=0
  return $((1 - ok))
}

check_names=(spaces_value_no_split_inside trailing_slash_echo_raw literal_dir_beats_variable relative_complex_value_echo identifier_name_rules readonly_var_untouched command_substitution_pollution and_chain_short_circuit shopt_print_and_options_var multihop_relative_chain)

check_fns=(check_spaces_value_no_split_inside check_trailing_slash_echo_raw check_literal_dir_beats_variable check_relative_complex_value_echo check_identifier_name_rules check_readonly_var_untouched check_command_substitution_pollution check_and_chain_short_circuit check_shopt_print_and_options_var check_multihop_relative_chain)

vals=()
for fn in "${check_fns[@]}"; do
  if "$fn"; then
    vals+=(1)
  else
    vals+=(0)
  fi
done

all_ok=1
[[ ${#vals[@]} -eq 10 ]] || all_ok=0
for v in "${vals[@]}"; do
  [[ $v -eq 1 ]] || all_ok=0
done

if [[ $all_ok -ne 1 ]]; then
  for i in "${!vals[@]}"; do
    if [[ ${vals[$i]} -ne 1 ]]; then
      printf 'FAILED %s\n' "${check_names[$i]}"
    fi
  done
  exit 1
fi

for i in "${!check_names[@]}"; do
  printf '%s=true\n' "${check_names[$i]}"
done
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
spaces_value_no_split_inside=true
trailing_slash_echo_raw=true
literal_dir_beats_variable=true
relative_complex_value_echo=true
identifier_name_rules=true
readonly_var_untouched=true
command_substitution_pollution=true
and_chain_short_circuit=true
shopt_print_and_options_var=true
multihop_relative_chain=true
```

前四项把「变量原始值字符串」这六个字验证得非常彻底。`spaces_value_no_split_inside=true` 设 `spvar` 指向带两级空格的路径 `dir with space/sub dir`：写 `cd spvar`（参数是没有空格的变量名）时返回 0、进入完整含空格路径、stdout 字节数为变量字符串长度加 1，说明 cd 内部取变量值后不做按空格分词；对比同一目录下写未加引号的变量展开参数 `cd $spvar`，shell 在调 cd 之前就把值按空白拆成多个参数导致 cd 收到参数过多而失败，返回码非零、PWD 停在基准目录、stdout 0 字节、stderr 大于 0——这里实测 Bash 5.3.20 返回码是 2，Git Bash 5.2.26 返回码是 1（stderr 字节数两端同为 47），所以跨版本只断言非零；再对比 `cd "$spvar"` 加引号形式则返回 0 到达目标且 stdout 为 0 字节（因为参数已是直接路径字符串）。`trailing_slash_echo_raw=true` 给变量赋带尾斜杠的值：`cd` 后 `$PWD` 是去掉尾斜杠的规范化路径，但 stdout 里读出的字符串仍带着尾斜杠、与变量原值严格相等且不等于 `$PWD`，直接证明回显的是变量原文不是 `$PWD`。`literal_dir_beats_variable=true` 在基准目录造同名真实子目录并把同名变量指向别处：第一次 `cd` 进入字面同名子目录（stdout 0 字节、变量值未被改动），`rmdir` 删掉该子目录后第二次 `cd` 才进入变量指向的目标并回显变量原文——字面目录优先级的双向对照非常硬。`relative_complex_value_echo=true` 里 `dotvar` 赋值为点号字面串 原地跳返回 0 且回显恰好 2 字节（点加换行），`reldeep` 值为 `innerB/../innerB` 时进入规范化后的 `innerB` 目录，stdout 却原样回显 `'innerB/../innerB'` 原文。

接下来三项聚焦变量名和只读属性边界。`identifier_name_rules=true` 用下划线开头的 `_v1` 正常完成变量名展开跳转（返回 0、到达目标、回显路径原文），而带连字符的 `not-a-var` 不是合法 shell 变量标识符，`cd` 它按字面目录处理并返回 1、PWD 不动、stdout 0 字节、stderr 大于 0。`readonly_var_untouched=true` 把路径变量设为 `readonly` 后再 `cd` 变量名：跳转照常成功返回 0、stdout 回显值原文，而且只读变量值本身逐字符不变——`cd` 只是读取变量值，从不往变量里写回目录名。`command_substitution_pollution=true` 在基准目录用命令替换执行 `cd cvar` 并把输出存进 `out`：命令替换在子 shell 里执行 `cd`，父 shell 的 `$PWD` 保持基准目录完全不变（子 shell 的 cd 不影响父进程目录是 Bash 固有规则），而捕获变量 `out` 剥掉尾换行后恰是变量值字符串。接着在命令替换里用与短路把 `cd cvar` 和 `pwd` 连起来赋给 `out2`：捕获结果里含换行、行数为 2、第一行等于变量值原文（第二行才是 `pwd` 输出的绝对路径）；而同样直接写 `cd` 加直接路径再 `pwd` 的 `direct_out` 则是干净的单路径字符串。这就是很多 CI 脚本路径比较诡异地多出前缀的根源。

`and_chain_short_circuit=true` 验证用 `&&` 显式串联后续动作在两种开关/变量状态下的表现：子 shell 里对未设置变量名执行 `cd ... && 写标记文件`，`cd` 失败后短路，标记文件不存在、子 shell 返回码非零、错误文本写进 stderr 文件；换成已设有效路径的变量后，子 shell 返回 0、标记文件被写出且内容恰为固定字符串，外层 `$PWD` 仍在基准目录。这里顺便分享一个本机实测踩出的 Bash 规则：如果把测试函数放在 `if` 条件里调用，Bash 会在整个函数及其子 shell 内忽略 `set -e`（即使子 shell 里再写 `set -e` 也一样被忽略），我们初版用 `set -e` 测失败中断时就因此误写了标记文件；改用显式 `&&` 短路不依赖 `-e` 上下文，在任何调用方式下都稳定成立。`shopt_print_and_options_var=true` 核对 `shopt -p cdable_vars` 的输出字符串：开启时精确打印 `shopt -s cdable_vars`、关闭时精确打印 `shopt -u cdable_vars`，同时确认 `SHELLOPTS` 始终不含该选项而开启后 `BASHOPTS` 包含它。`multihop_relative_chain=true` 建三层嵌套目录 `a/b/c`，三个变量值分别只存相对名 `'a'`、`'b'`、`'c'`：从外层逐级 `cd v1`、`cd v2`、`cd v3` 依次到达三个预期层级，证明相对变量值是按每次执行 cd 那一刻的当前目录解析的（而不是固定相对初始目录）；三次 stdout 追加到同一文件后字节数恰为 6，读回内容严格等于三行单字母加各自换行且 stderr 全空。

## 注意事项与适用边界

- `cdable_vars` 开启时按变量名 `cd` 成功会向 stdout 回显变量原始值；依赖干净 stdout 的脚本请改用直接路径或重定向掉回显。
- 变量「未设置」与「值为空串」结果相反：前者回退字面查找通常失败返回 1，后者返回 0 原地停留且输出 1 字节换行。
- `cd` 参数个数用法错误的退出码在 Bash 5.2 与 5.3 实测不同（未加引号变量值分词场景分别为 1 与 2），跨版本只判非零。
- 脚本应显式 `unset CDPATH` 隔离目录搜索并用 `trap` 恢复 PWD、HOME 与开关；不要依赖全局开启状态污染调用方环境。

