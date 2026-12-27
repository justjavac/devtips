---
title: Bash source 与 sourcepath：裸文件名搜索顺序陷阱
slug: bash-sourcepath-source-path-search-order
summary: source 裸文件名优先搜 PATH 再回退当前目录，路径含斜杠则完全跳过 PATH。
category: bash-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-08-31'
publishedAt: '2026-08-31'
tags:
- bash
- shell
- source
- sourcepath
- git-bash
---

讲清 Bash 内置命令 `source`（等价于点号 `.`）加载文件时的路径搜索规则：`shopt` 的 `sourcepath` 开关如何控制 `PATH` 查找、为什么裸写文件名会加载 `PATH` 里的同名文件而不是当前目录、以及路径里含不含斜杠造成的本质差异。

很多开发者写 Shell 脚本的第一行依赖加载就是 `source common.sh`，然后默认它一定会去找当前工作目录下的 `./common.sh`。在本机默认开启 `sourcepath` 的环境里实测，只要 `PATH` 靠前的一个目录里也恰好放着一份 `common.sh`，Bash 会**优先加载 `PATH` 里的那份**，当前目录那份哪怕就摆在眼皮底下也会被彻底无视！反过来，如果你为了防止这种问题改成 `shopt -u sourcepath` 关掉选项，结果又不小心在另一个不含该文件的目录里 `source common.sh`，Bash 也**不会**再去 `PATH` 里兜底查找，而是直接返回非零退出码 `1`。

本文所有测试都在临时沙盒目录里搭好 `dirA`（当前目录）、`binB`、`binC` 与 `emptydir` 四个隔离目录，放入内容只有一行变量赋值的同名或异名脚本文件，分别在 PATH 里的 Bash 5.3.20 与 Git for Windows 自带的 `C:/Program Files/Git/bin/bash.exe`（Bash 5.2.26）下完整运行——两端的断言与输出逐字节完全一致，退出码均为 0，脚本 stderr 为空。因为 Bash 属于本机 Git Bash 工具链的一环，本文 `tools` 关联 `git`。

读完你会拿到一张清晰的搜索决策表：文件名不含 `/` 时 `sourcepath` 开着是「先搜 `PATH` 从左到右、找不到再回退当前目录」，关掉后是「只找当前目录绝不碰 `PATH`」；而只要文件名里含 `/`（不管是 `./lib.sh`、`subdir/common.sh` 还是绝对路径），无论 `sourcepath` 开关状态如何都直接按路径解析、完全跳过 `PATH`。最后还会讲 `source` 失败返回码、`set -e` 中止行为、残留旧变量陷阱，以及 `$BASH_SOURCE[0]` 在被搜索加载的文件里到底等于裸文件名还是解析后的完整路径。

## 操作与核心参数

下面这段核心代码用 `mktemp -d` 创建临时沙盒并设置 `trap` 退出清理，在 `dirA` 放当前目录版 `lib.sh`，在 `binB` 和 `binC` 放不同标记的同名 `lib.sh`。子 shell 里依次执行默认 `source lib.sh`、显式 `./lib.sh`、关闭 `sourcepath` 后再 `source`、关闭后去空目录 `source`、颠倒 `PATH` 顺序、搜索 `PATH` 里不存在的仅当前目录文件，以及故意 `source` 不存在的脚本文件。所有预期失败的 stderr 都重定向进临时目录内的文件检查非空，因此整段运行 stderr 严格为空且多轮输出逐字节一致。

```bash
set +e
export LC_ALL=C
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/dirA" "$tmp/binB" "$tmp/binC" "$tmp/emptydir"
printf '%s\n' "src_tag='CUR_DIR'" > "$tmp/dirA/lib.sh"
printf '%s\n' "src_tag='PATH_B'" > "$tmp/binB/lib.sh"
printf '%s\n' "src_tag='PATH_C'" > "$tmp/binC/lib.sh"
printf '%s\n' "only_cwd='ONLY_CWD_VAL'" > "$tmp/dirA/onlycwd.sh"
res=$( (
  cd "$tmp/dirA" || exit 9
  shopt -q sourcepath; sp0=$?
  PATH="$tmp/binB:$tmp/binC"; export PATH
  source lib.sh; r1=$?; t1=$src_tag
  source ./lib.sh; r2=$?; t2=$src_tag
  shopt -u sourcepath
  source lib.sh; r3=$?; t3=$src_tag
  cd "$tmp/emptydir"
  source lib.sh 2>"$tmp/off_miss_err"; r4=$?
  shopt -s sourcepath
  PATH="$tmp/binC:$tmp/binB"; export PATH
  source lib.sh; t5=$src_tag
  cd "$tmp/dirA"
  PATH="$tmp/binB:$tmp/emptydir"; export PATH
  source onlycwd.sh; t6=$only_cwd
  printf '%s %s %s %s %s %s %s %s %s %s %s\n' "$sp0" "$r1" "$t1" "$r2" "$t2" "$r3" "$t3" "$r4" "$t5" "$t6"
) 2>"$tmp/main_err" )
sp0=''; r1=''; t1=''; r2=''; t2=''; r3=''; t3=''; r4=''; t5=''; t6=''
read -r sp0 r1 t1 r2 t2 r3 t3 r4 t5 t6 <<< "$res"
( cd "$tmp/dirA"; source dt_missing_never_999.sh 2>"$tmp/miss_err"; echo $? > "$tmp/mrc" ) 2>"$tmp/miss_outer_err"
mrc=$(cat "$tmp/mrc")
shopt -q sourcepath
sp_parent=$?
echo "default_sourcepath_rc=$sp0"
echo "bare_source_tag=$t1"
echo "dot_slash_tag=$t2"
echo "sourcepath_off_tag=$t3"
echo "sourcepath_off_emptydir_rc=$r4"
echo "reordered_path_tag=$t5"
echo "cwd_fallback_tag=$t6"
echo "missing_rc=$mrc"
echo "parent_clean=$([ "$sp_parent" -eq 0 ] && [ ! -s "$tmp/main_err" ] && [ -s "$tmp/miss_err" ] && echo yes)"
exit 0
```

| 找不到时的行为与返回值 | 文件查找顺序（实测） | 找不到时的行为与返回值 |
|---|---|---|
| `shopt -s sourcepath`（默认开启）+ 裸文件名 | 按 `PATH` 从左到右搜第一个含该文件的目录，全没搜到再回退当前目录 | 返回码 `1`，向 stderr 输出找不到文件提示，不改变原变量 |
| `shopt -u sourcepath`（关闭）+ 裸文件名 | 只在当前工作目录查找，完全跳过 `PATH` 列表 | 即使 `PATH` 目录里有同名文件也返回码 `1` 并写 stderr |
| 参数含 `/`（如 `./lib.sh` 或 `subdir/a.sh`） | 忽略 `sourcepath` 开关与 `PATH`，直接按该路径相对当前目录或绝对解析 | 返回码 `1` 并写 stderr；即使 `PATH` 里有同名文件也不会去搜 |
| `PATH` 中目录先后顺序 | 越靠左的目录优先级越高，先匹配先得，不比较修改时间也不合并 | 调整 `PATH` 顺序会直接改变 `source lib.sh` 实际加载的文件 |
| `PATH` 中显式含 `.` 目录项 | `.` 只是 `PATH` 中普通一项，按其所处位置参与从左到右匹配 | `.` 排最前时先命中当前目录；排在 `binB` 后则先命中 `binB` |
| `source` 失败与 `set -e` | `source` 找不到文件返回非零码 `1` 并向 stderr 打印诊断 | 开启 `set -e` 时立即中止后续命令；未开启时继续执行导致旧变量残留 |
| 被加载文件内的 `return N` | `source` 把该显式 `return` 码作为自己的返回码向外传递 | 实测 `return 7` 与 `return 3` 分别使 `source` 返回 `7` 与 `3` |
| 被加载文件里的 `BASH_SOURCE[0]` | 经 `PATH` 找到时为解析出的完整路径；相对路径 source 时为传入相对形式 | `${BASH_SOURCE[0]%/*}` 可拿到对应目录前缀，但相对形式依赖当前 cwd |

## 排查脚本加载了错误同名库文件的隐形 Bug

想象这样一个真实线上故障：你写了一个部署脚本 `deploy.sh`，开头图省事写了 `source common.sh` 引入当前目录里的公共函数库。开发机上一直好好的，上了某台服务器却突然执行了一套完全陌生的逻辑——查下来才发现服务器的 `PATH` 里包含一个运维公共工具目录 `/opt/ops-bin`，那个目录里也有一份历史遗留的 `common.sh`。因为 `sourcepath` 默认开启，Bash 拿着不带斜杠的 `common.sh` 先去 `PATH` 里翻，命中了 `/opt/ops-bin/common.sh` 就直接执行了，根本没碰你项目目录里那份正确的库。更糟的是 `source` 成功了（返回码 0），脚本没有任何报错就继续往下跑，直到后面业务逻辑错乱才暴露问题。

要修这种 Bug，第一步不是盲目 `shopt -u sourcepath` 全局改 Shell 行为，而是先明确你的加载意图。如果意图是「加载当前目录（或脚本所在目录）的指定文件」，最稳的写法是让参数里带斜杠：在当前目录下写 `source ./common.sh`，在子目录下写 `source ./lib/common.sh`，或者拼绝对路径——只要参数里出现 `/`，Bash 就完全跳过 `PATH` 搜索，永远不会被别的同名文件截胡。写通用工具脚本需要「相对脚本文件自身所在目录加载兄弟库」时，常用 `${BASH_SOURCE[0]%/*}` 取得脚本目录前缀再拼出绝对或带 `./` 的路径；但要注意实测中如果源文件是通过相对路径如 `./sub/lib.sh` 被加载的，`BASH_SOURCE[0]` 保留的是这个相对形式，此时若源文件内部又执行了 `cd`，目录前缀的含义就会变，关键路径最好在加载初期用绝对路径固定下来。

第二步是检查 `source` 的返回码与失败后果。`source` 找不到文件时返回码是 `1`，但只要你的脚本没开 `set -e`、也没用 `||` 或 `if` 接住这个返回码，Bash 会照样执行下一行。此时被加载库里本该赋值的配置变量仍保留调用前的旧值（我们的测试预置 `cfg_val='OLD'`，故意 `source` 失败文件后它原封不动还是 `'OLD'`）——这就是典型的「脏变量静默残留」故障。工程写法上，要么在脚本开头谨慎使用 `set -e`（并理解它在子 shell、条件判断中的边界），要么对关键依赖显式写成 `source "$lib_path" || { printf 'load failed\n' >&2; exit 1; }` 或用 `if ! source "$lib_path"; then ... return 1; fi`。测试或插件隔离场景下，如果确实希望改变 `sourcepath` 或 `PATH` 做对照实验，把修改放进子 shell `( ... )` 里执行，实测父 shell 的 `shopt` 状态和 `PATH` 字符串完全不受影响——但记住 `source` 本身是设计用来在当前 Shell 里执行赋值和定义函数的，所以在子 shell 里 `source` 得到的变量不会传回父 shell，父进程要取结果得通过文件或输出传递。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
set +e
export LC_ALL=C
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
orig_path=$PATH
mkdir -p "$tmp/dirA/subdir/sub" "$tmp/binB/subdir" "$tmp/binC" "$tmp/emptydir"
printf '%s\n' "src_tag='CUR_DIR'" > "$tmp/dirA/lib.sh"
printf '%s\n' "src_tag='PATH_B'" > "$tmp/binB/lib.sh"
printf '%s\n' "src_tag='PATH_C'" > "$tmp/binC/lib.sh"
printf '%s\n' "only_cwd_tag='ONLY_CWD'" > "$tmp/dirA/onlycwd.sh"
printf '%s\n' "sub_tag='CWD_SUBDIR'" > "$tmp/dirA/subdir/common.sh"
printf '%s\n' "sub_tag='PATH_SUBDIR'" > "$tmp/binB/subdir/common.sh"

ok1=0
( shopt -q sourcepath ) 2>"$tmp/e1"
[ "$?" -eq 0 ] && ok1=1

ok2=0
(
  cd "$tmp/dirA" || exit 9
  PATH="$tmp/binB:$tmp/binC"
  export PATH
  src_tag=''
  source lib.sh 2>"$tmp/in2_err"
  r=$?
  printf '%s %s\n' "$r" "$src_tag" > "$tmp/res2"
) 2>"$tmp/out2_err"
r2=''; t2=''
read -r r2 t2 < "$tmp/res2"
if [ "$r2" = "0" ] && [ "$t2" = "PATH_B" ] && [ ! -s "$tmp/in2_err" ] && [ ! -s "$tmp/out2_err" ]; then ok2=1; fi

ok3=0
(
  cd "$tmp/dirA" || exit 9
  PATH="$tmp/binB:$tmp/binC"
  export PATH
  src_tag=''
  source ./lib.sh 2>"$tmp/in3_err"
  r=$?
  printf '%s %s\n' "$r" "$src_tag" > "$tmp/res3"
) 2>"$tmp/out3_err"
r3=''; t3=''
read -r r3 t3 < "$tmp/res3"
if [ "$r3" = "0" ] && [ "$t3" = "CUR_DIR" ] && [ ! -s "$tmp/in3_err" ] && [ ! -s "$tmp/out3_err" ]; then ok3=1; fi

ok4=0
(
  cd "$tmp/dirA" || exit 9
  shopt -u sourcepath
  src_tag=''
  source lib.sh 2>"$tmp/in4_err"
  r=$?
  printf '%s %s\n' "$r" "$src_tag" > "$tmp/res4"
) 2>"$tmp/out4_err"
r4=''; t4=''
read -r r4 t4 < "$tmp/res4"
if [ "$r4" = "0" ] && [ "$t4" = "CUR_DIR" ] && [ ! -s "$tmp/in4_err" ] && [ ! -s "$tmp/out4_err" ]; then ok4=1; fi

ok5=0
(
  cd "$tmp/emptydir" || exit 9
  shopt -u sourcepath
  PATH="$tmp/binB:$tmp/emptydir"
  export PATH
  unset src_tag
  source lib.sh 2>"$tmp/in5_err"
  r=$?
  t=${src_tag:-EMPTY}
  printf '%s %s\n' "$r" "$t" > "$tmp/res5"
) 2>"$tmp/out5_err"
r5=''; t5=''
read -r r5 t5 < "$tmp/res5"
if [ "$r5" = "1" ] && [ "$t5" = "EMPTY" ] && [ -s "$tmp/in5_err" ] && [ ! -s "$tmp/out5_err" ]; then ok5=1; fi

ok6=0
(
  cd "$tmp/dirA" || exit 9
  PATH="$tmp/binC:$tmp/binB"
  export PATH
  src_tag=''
  source lib.sh 2>"$tmp/in6a_err"
  r=$?
  printf '%s %s\n' "$r" "$src_tag" > "$tmp/res6a"
  PATH="$tmp/binB:$tmp/binC"
  export PATH
  src_tag=''
  source lib.sh 2>"$tmp/in6b_err"
  r=$?
  printf '%s %s\n' "$r" "$src_tag" > "$tmp/res6b"
) 2>"$tmp/out6_err"
r6a=''; t6a=''; r6b=''; t6b=''
read -r r6a t6a < "$tmp/res6a"
read -r r6b t6b < "$tmp/res6b"
if [ "$r6a" = "0" ] && [ "$t6a" = "PATH_C" ] && [ "$r6b" = "0" ] && [ "$t6b" = "PATH_B" ] && [ ! -s "$tmp/out6_err" ]; then ok6=1; fi

ok7=0
(
  cd "$tmp/dirA" || exit 9
  shopt -s sourcepath
  PATH="$tmp/binB:$tmp/emptydir"
  export PATH
  unset only_cwd_tag
  source onlycwd.sh 2>"$tmp/in7_err"
  r=$?
  t=${only_cwd_tag:-NONE}
  printf '%s %s\n' "$r" "$t" > "$tmp/res7"
) 2>"$tmp/out7_err"
r7=''; t7=''
read -r r7 t7 < "$tmp/res7"
if [ "$r7" = "0" ] && [ "$t7" = "ONLY_CWD" ] && [ ! -s "$tmp/in7_err" ] && [ ! -s "$tmp/out7_err" ]; then ok7=1; fi

ok8=0
(
  cd "$tmp/dirA" || exit 9
  PATH="$tmp/binB:$tmp/binC"
  export PATH
  src_tag=''
  . lib.sh 2>"$tmp/in8a_err"
  ra=$?
  ta=$src_tag
  src_tag=''
  source lib.sh 2>"$tmp/in8b_err"
  rb=$?
  tb=$src_tag
  printf '%s %s %s %s\n' "$ra" "$ta" "$rb" "$tb" > "$tmp/res8"
) 2>"$tmp/out8_err"
ra=''; ta=''; rb=''; tb=''
read -r ra ta rb tb < "$tmp/res8"
if [ "$ra" = "0" ] && [ "$ta" = "PATH_B" ] && [ "$rb" = "0" ] && [ "$tb" = "PATH_B" ] && [ ! -s "$tmp/out8_err" ]; then ok8=1; fi

(
  shopt -u sourcepath
  PATH="/nowhere_missing_dir_abc"
  export PATH
) 2>"$tmp/out9_err"
shopt -q sourcepath
sp_parent=$?
ok9=0
if [ "$sp_parent" -eq 0 ] && [ "$PATH" = "$orig_path" ] && [ ! -s "$tmp/out9_err" ]; then ok9=1; fi

ok10=0
(
  cd "$tmp/dirA" || exit 9
  shopt -s sourcepath
  PATH="$tmp/binB:$tmp/binC"
  export PATH
  sub_tag=''
  source subdir/common.sh 2>"$tmp/in10_err"
  r=$?
  printf '%s %s\n' "$r" "$sub_tag" > "$tmp/res10"
) 2>"$tmp/out10_err"
r10=''; st10=''
read -r r10 st10 < "$tmp/res10"
if [ "$r10" = "0" ] && [ "$st10" = "CWD_SUBDIR" ] && [ ! -s "$tmp/in10_err" ] && [ ! -s "$tmp/out10_err" ]; then ok10=1; fi


fail_all=0
emit() {
  if [ "$2" -eq 1 ]; then
    printf '%s=true\n' "$1"
  else
    printf '%s=false\n' "$1"
    fail_all=1
  fi
}

emit default_sourcepath_enabled "$ok1"
emit bare_source_searches_path_first "$ok2"
emit dot_slash_source_uses_cwd "$ok3"
emit sourcepath_off_uses_cwd "$ok4"
emit sourcepath_off_no_path_fallback "$ok5"
emit path_left_to_right_priority "$ok6"
emit cwd_fallback_when_not_in_path "$ok7"
emit dot_and_source_same_search "$ok8"
emit subshell_isolation_parent_intact "$ok9"
emit relative_slash_path_skips_path "$ok10"

if [ "$fail_all" -ne 0 ]; then
  exit 1
fi
exit 0
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
default_sourcepath_enabled=true
bare_source_searches_path_first=true
dot_slash_source_uses_cwd=true
sourcepath_off_uses_cwd=true
sourcepath_off_no_path_fallback=true
path_left_to_right_priority=true
cwd_fallback_when_not_in_path=true
dot_and_source_same_search=true
subshell_isolation_parent_intact=true
relative_slash_path_skips_path=true
```

![Bash source 与 sourcepath：裸文件名搜索顺序陷阱 终端实测输出截图](/images/bash-sourcepath-source-path-search-order-output.png)

先看选项默认值与最核心的「PATH 优先于当前目录」现象。`default_sourcepath_enabled=true` 验证在没有做任何 `shopt` 修改的新环境里执行 `shopt -q sourcepath` 返回码就是 `0`（选项默认开启）。接着 `bare_source_searches_path_first=true` 模拟最经典的踩坑现场：当前目录 `dirA` 里放着内容为 「src_tag='CUR_DIR'」 的 `lib.sh`，`PATH` 被设为 `binB:binC`（其中 `binB/lib.sh` 里写的是 「src_tag='PATH_B'」，`binC/lib.sh` 里写的是 「src_tag='PATH_C'」），在 `dirA` 下执行裸文件名 `source lib.sh`。实测返回码 `r2` 为 `0`、`src_tag` 最终值 `t2` 精确为 **`PATH_B`**，且源文件内外两个 stderr 捕获文件全为空。这证明了不带斜杠的 `source lib.sh` 不是「先找当前目录」，而是拿着 `lib.sh` 按 `PATH` 目录列表逐个找过去，先碰到 `binB` 里的就用它了，当前目录那份 `CUR_DIR` 根本没被打开。

第三、第四行展示两条「强制落在当前目录」的路线。`dot_slash_source_uses_cwd=true` 在完全相同的 「PATH="binB:binC"」 和 `sourcepath` 开启状态下只把命令改成 `source ./lib.sh`，结果返回码 `r3` 为 `0`、`src_tag` 变成 **`'CUR_DIR'`**——参数里一旦带上斜杠 `/`（哪怕只是 `./` 这一个点加斜杠），Bash 就不再拿它去 `PATH` 里搜，而是直接按当前目录的相对路径打开文件。`sourcepath_off_uses_cwd=true` 则是另一条路线：保持参数为不带斜杠的 `lib.sh`，但在子 shell 里先执行 `shopt -u sourcepath` 把选项关掉，再回到 `dirA` 执行 `source lib.sh`，同样得到返回码 `0` 和 `'CUR_DIR'`。那关掉 `sourcepath` 后是不是等于「当前目录优先、找不到再搜 PATH」呢？第五行 `sourcepath_off_no_path_fallback=true` 给出否定答案，而且结果比很多人猜的更严格：在子 shell 里 `shopt -u sourcepath` 后切到 `emptydir`（里面没有任何 `lib.sh`），同时 `PATH` 里明确包含放着 `lib.sh` 的 `binB`，执行 `source lib.sh` 实测返回码是 **`1`**、`src_tag` 保持未设置（用 `EMPTY` 占位记录），捕获 stderr 的文件非空、外层脚本 stderr 为空。也就是说 `sourcepath` 一关，裸文件名就**只看当前目录**，连「去 `PATH` 兜底」都被彻底关掉了。

第六、第七行把 `PATH` 顺序和「当前目录回退」讲圆。`path_left_to_right_priority=true` 在同一个子 shell 里先设 「PATH="binC:binB"」 执行 `source lib.sh`，再设 「PATH="binB:binC"」 执行一次，两次返回码都是 `0`，但读到的标记分别是 `PATH_C` 和 `PATH_B`——说明 `PATH` 列表是严格从左到右优先匹配的，谁先被搜到就用谁，Bash 不会比较两个 `lib.sh` 的修改时间选新的，也不会把两份文件内容合并。`cwd_fallback_when_not_in_path=true` 则补上了开启 `sourcepath` 时的第二段搜索逻辑：保持 `sourcepath` 开启，`PATH` 设为 `"$tmp/binB:$tmp/emptydir"`（里面只有 `lib.sh`，没有 `onlycwd.sh`），而当前目录 `dirA` 里有 `onlycwd.sh`（内容是 「only_cwd_tag='ONLY_CWD'」）。此时执行 `source onlycwd.sh` 返回码为 **`0`**，变量值精确为 `'ONLY_CWD'`，stderr 完全为空！把第二行与第五、第七行合起来就是一张完整决策表：`sourcepath` 开 + 裸文件名 = 先按 `PATH` 顺序搜，搜遍 `PATH` 没找到才回退当前目录，两处都没有才返回 `1`；`sourcepath` 关 + 裸文件名 = 直接只查当前目录，查不到立刻返回 `1`。

最后三行验证别名等价、父 shell 隔离和「含斜杠相对子路径」。`dot_and_source_same_search=true` 对比点号 `. lib.sh` 与 `source lib.sh` 在 「PATH="binB:binC"」 下的结果，两次返回码都是 `0`、变量值都是 `PATH_B`——在非 POSIX 模式的 Bash 里 `source` 就是 `.` 的等价内建写法，搜索规则没有任何区别。`subshell_isolation_parent_intact=true` 先在一个独立子 shell 里执行 `shopt -u sourcepath` 并把 `PATH` 改成不存在的 `/nowhere_missing_dir_abc`，子 shell 结束后在父 shell 里检查 `shopt -q sourcepath` 返回码仍为 `0`、`$PATH` 字符串与进入前保存的 `$orig_path` 完全相等——用子 shell 包起来做选项和环境变量实验不会污染外层 Shell 状态。最后一行 `relative_slash_path_skips_path=true` 专门破除「只有 `./` 开头才跳过 `PATH`」的误解：文件 `subdir/common.sh` 在当前目录 `dirA` 下内容是 「sub_tag='CWD_SUBDIR'」，在 `binB/subdir/` 下也有同名文件内容是 「sub_tag='PATH_SUBDIR'」，`PATH` 设为 `binB` 在最前、`sourcepath` 开启，执行不带 `./` 前缀但**含有斜杠**的 `source subdir/common.sh`——结果返回码 `0`、`sub_tag` 为 **`CWD_SUBDIR`**！只要参数字符串里任何位置含有 `/`，Bash 就把它当路径处理而不是裸文件名处理，直接按当前目录相对解析，绝不会去 `binB/subdir` 里找。

## 常见报错与排查对照

下表整理了 `source` 加载路径与返回状态相关的典型故障现象、根因和处理方法。注意 Bash 在找不到文件时写入 stderr 的那行诊断文本里会带有当前脚本名和输入的文件路径，做自动化断言时建议像本文脚本一样把 stderr 重定向到临时文件后检查文件是否非空，或匹配固定子串，不要把含随机临时目录路径的整行原文硬编码进期望值。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `source lib.sh` 执行了系统另一目录里的同名脚本 | `sourcepath` 默认开启且裸文件名优先按 `PATH` 搜索，当前目录未优先 | 改成 `source ./lib.sh` 带斜杠路径，或传入脚本目录拼接出的绝对路径 |
| `source` 返回 `1` 报错后脚本继续跑且变量是旧值 | 未开 `set -e` 也未检查 `source` 返回码，失败文件未执行任何赋值 | 用 `if source ...; then ... fi` 分支处理加载结果，或开启 `set -e` 遇错即停 |
| 关闭 `sourcepath` 后在子目录里 source 失败 | 误以为关闭选项只是「当前目录优先」仍会回退 `PATH`，实际完全不搜 `PATH` | 裸文件名缺文件时改传显式路径如 `$dir/lib.sh`，或先切回正确目录再 source |
| `source ./subdir/a.sh` 在服务器上找不到文件 | 带斜杠路径相对于当前工作目录解析，而脚本运行时 cwd 不是脚本所在目录 | 使用脚本所在目录绝对路径拼接，不依赖调用者传入的当前目录 |
| `source subdir/a.sh` 明明 `PATH` 里有却返回 1 | 参数含 `/` 时完全跳过 `PATH` 搜索，只在当前目录找相对路径 | 补全相对当前目录的真实路径（带 `./` 或完整子路径）或直接给绝对路径 |
| 开启 `set -e` 后脚本在加载可选插件时意外退出 | 可选插件文件不存在导致 `source` 返回非零码，`set -e` 立即中止脚本 | 可选加载写成 `if [ -f "$f" ]; then source "$f"; fi` 避免非零状态触发退出 |
| 调试脚本改了 `shopt` 或 `PATH` 影响后续步骤 | 在父 shell 里直接执行了 `shopt -u` 或修改了全局 `PATH` | 把临时改动包在子 shell `( ... )` 中执行，让环境变更随子 shell 结束失效 |
| 用 `${BASH_SOURCE[0]%/*}` 拼路径结果相对位置错乱 | 源文件若以相对路径被 source，`BASH_SOURCE` 前缀也是相对当前 cwd 的形式 | 在 `cd` 切换目录之前先把脚本目录转成绝对路径保存到变量里再使用 |

## BASH_SOURCE 取值、返回码与 set -e 边界

进阶脚本把基础规则往底层再推进一步：验证「参数含斜杠但文件只存在于 `PATH` 目录」时确实不会回退去 `PATH` 搜，检查 `sourcepath` 关闭时带斜杠路径依旧正常工作，实测缺失文件触发的 stderr 捕获与 `set -e` 立即中止机制，并核对 `$BASH_SOURCE[0]` 在「经 PATH 搜索加载」与「显式相对路径加载」两种来源下的不同取值，最后验证 `return N` 透传、`PATH=""` 空值回退和 `PATH` 中 `.` 项的顺序效果。

```bash
set +e
export LC_ALL=C
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
orig_path=$PATH
mkdir -p "$tmp/dirA/subdir/sub" "$tmp/binB/subdir" "$tmp/binC" "$tmp/emptydir"
printf '%s\n' "src_tag='CUR_DIR'" > "$tmp/dirA/lib.sh"
printf '%s\n' "src_tag='PATH_B'" > "$tmp/binB/lib.sh"
printf '%s\n' "src_tag='PATH_C'" > "$tmp/binC/lib.sh"
printf '%s\n' "only_cwd_tag='ONLY_CWD'" > "$tmp/dirA/onlycwd.sh"
printf '%s\n' "sub_tag='CWD_SUBDIR'" > "$tmp/dirA/subdir/common.sh"
printf '%s\n' "sub_tag='PATH_SUBDIR'" > "$tmp/binB/subdir/common.sh"

printf '%s\n' "only_b_sub='B_ONLY_SUB'" > "$tmp/binB/subdir/onlyb.sh"
printf '%s\n' 'bs_full="${BASH_SOURCE[0]}"' > "$tmp/binB/bss.sh"
printf '%s\n' 'self_dir="${BASH_SOURCE[0]%/*}"' > "$tmp/dirA/subdir/sub/rel_ref.sh"
printf '%s\n' "return 7" > "$tmp/dirA/ret7.sh"
printf '%s\n' "return 3" > "$tmp/dirA/ret3.sh"
printf '%s\n' "s_tag='DONE'" > "$tmp/dirA/assign_ok.sh"

ok1=0
(
  cd "$tmp/dirA" || exit 9
  shopt -s sourcepath
  PATH="$tmp/binB:$tmp/emptydir"
  export PATH
  unset only_b_sub
  source subdir/onlyb.sh 2>"$tmp/in1_err"
  r=$?
  t=${only_b_sub:-NONE}
  printf '%s %s\n' "$r" "$t" > "$tmp/res1"
) 2>"$tmp/out1_err"
r1=''; t1=''
read -r r1 t1 < "$tmp/res1"
if [ "$r1" = "1" ] && [ "$t1" = "NONE" ] && [ -s "$tmp/in1_err" ] && [ ! -s "$tmp/out1_err" ]; then ok1=1; fi

ok2=0
(
  cd "$tmp/dirA" || exit 9
  shopt -u sourcepath
  sub_tag=''
  source ./subdir/common.sh 2>"$tmp/in2_err"
  r=$?
  shopt -q sourcepath
  sp=$?
  printf '%s %s %s\n' "$r" "$sub_tag" "$sp" > "$tmp/res2"
) 2>"$tmp/out2_err"
r2=''; st2=''; sp2=''
read -r r2 st2 sp2 < "$tmp/res2"
if [ "$r2" = "0" ] && [ "$st2" = "CWD_SUBDIR" ] && [ "$sp2" != "0" ] && [ ! -s "$tmp/in2_err" ] && [ ! -s "$tmp/out2_err" ]; then ok2=1; fi

ok3=0
(
  cd "$tmp/dirA" || exit 9
  shopt -s sourcepath
  source dt_no_such_lib_file_98765.sh 2>"$tmp/in3_err"
  r=$?
  printf '%s\n' "$r" > "$tmp/res3"
) 2>"$tmp/out3_err"
r3=$(cat "$tmp/res3")
if [ "$r3" = "1" ] && [ -s "$tmp/in3_err" ] && [ ! -s "$tmp/out3_err" ]; then ok3=1; fi

(
  set -e
  cd "$tmp/dirA" || exit 9
  source dt_missing_set_e_777.sh
  printf '%s\n' 'reached' > "$tmp/after_se"
) 2>"$tmp/se_err"
se_rc=$?
ok4=0
if [ "$se_rc" -eq 1 ] && [ ! -e "$tmp/after_se" ] && [ -s "$tmp/se_err" ]; then ok4=1; fi

ok5=0
(
  cd "$tmp/dirA" || exit 9
  shopt -s sourcepath
  PATH="$tmp/binB:$tmp/emptydir"
  export PATH
  source bss.sh 2>"$tmp/in5_err"
  r=$?
  sd="${bs_full%/*}"
  if [ "$r" -eq 0 ] && [ "$bs_full" = "$tmp/binB/bss.sh" ] && [ "$sd" = "$tmp/binB" ]; then
    printf 'yes\n' > "$tmp/res5"
  else
    printf 'no\n' > "$tmp/res5"
  fi
) 2>"$tmp/out5_err"
v5=$(cat "$tmp/res5")
if [ "$v5" = "yes" ] && [ ! -s "$tmp/in5_err" ] && [ ! -s "$tmp/out5_err" ]; then ok5=1; fi

ok6=0
(
  cd "$tmp/dirA" || exit 9
  source ./subdir/sub/rel_ref.sh 2>"$tmp/in6_err"
  r=$?
  printf '%s %s\n' "$r" "$self_dir" > "$tmp/res6"
) 2>"$tmp/out6_err"
r6=''; sd6=''
read -r r6 sd6 < "$tmp/res6"
if [ "$r6" = "0" ] && [ "$sd6" = "./subdir/sub" ] && [ ! -s "$tmp/in6_err" ] && [ ! -s "$tmp/out6_err" ]; then ok6=1; fi

ok7=0
(
  cd "$tmp/dirA" || exit 9
  source ./ret7.sh 2>"$tmp/in7_err"
  r7=$?
  source ./ret3.sh 2>"$tmp/in7b_err"
  r3=$?
  s_tag=''
  source ./assign_ok.sh 2>"$tmp/in7c_err"
  rf=$?
  printf '%s %s %s %s\n' "$r7" "$r3" "$rf" "$s_tag" > "$tmp/res7"
) 2>"$tmp/out7_err"
v7a=''; v7b=''; v7c=''; v7d=''
read -r v7a v7b v7c v7d < "$tmp/res7"
if [ "$v7a" = "7" ] && [ "$v7b" = "3" ] && [ "$v7c" = "0" ] && [ "$v7d" = "DONE" ] && [ ! -s "$tmp/out7_err" ]; then ok7=1; fi

ok8=0
(
  cd "$tmp/dirA" || exit 9
  shopt -s sourcepath
  PATH=""
  export PATH
  src_tag=''
  source lib.sh 2>"$tmp/in8a_err"
  ra=$?
  ta=$src_tag
  cd "$tmp/emptydir" || exit 9
  shopt -u sourcepath
  PATH="$tmp/binB"
  export PATH
  unset src_tag
  source lib.sh 2>"$tmp/in8b_err"
  rb=$?
  printf '%s %s %s\n' "$ra" "$ta" "$rb" > "$tmp/res8"
) 2>"$tmp/out8_err"
v8a=''; v8b=''; v8c=''
read -r v8a v8b v8c < "$tmp/res8"
if [ "$v8a" = "0" ] && [ "$v8b" = "CUR_DIR" ] && [ "$v8c" = "1" ] && [ -s "$tmp/in8b_err" ] && [ ! -s "$tmp/out8_err" ]; then ok8=1; fi

ok9=0
(
  cd "$tmp/dirA" || exit 9
  shopt -s sourcepath
  PATH=".:$tmp/binB"
  export PATH
  src_tag=''
  source lib.sh 2>"$tmp/in9a_err"
  ra=$?
  ta=$src_tag
  PATH="$tmp/binB:."
  export PATH
  src_tag=''
  source lib.sh 2>"$tmp/in9b_err"
  rb=$?
  tb=$src_tag
  printf '%s %s %s %s\n' "$ra" "$ta" "$rb" "$tb" > "$tmp/res9"
) 2>"$tmp/out9_err"
v9a=''; v9b=''; v9c=''; v9d=''
read -r v9a v9b v9c v9d < "$tmp/res9"
if [ "$v9a" = "0" ] && [ "$v9b" = "CUR_DIR" ] && [ "$v9c" = "0" ] && [ "$v9d" = "PATH_B" ] && [ ! -s "$tmp/out9_err" ]; then ok9=1; fi

ok10=0
(
  cd "$tmp/dirA" || exit 9
  shopt -s sourcepath
  PATH="$tmp/binB"
  export PATH
  cfg_val='OLD'
  source dt_missing_cfg_999.sh 2>"$tmp/in10_err"
  rfail=$?
  stale=$cfg_val
  cond_tag='no'
  src_tag=''
  if source lib.sh; then
    cond_tag='yes'
  fi
  printf '%s %s %s %s\n' "$rfail" "$stale" "$cond_tag" "$src_tag" > "$tmp/res10"
) 2>"$tmp/out10_err"
r10a=''; r10b=''; r10c=''; r10d=''
read -r r10a r10b r10c r10d < "$tmp/res10"
if [ "$r10a" = "1" ] && [ "$r10b" = "OLD" ] && [ "$r10c" = "yes" ] && [ "$r10d" = "PATH_B" ] && [ -s "$tmp/in10_err" ] && [ ! -s "$tmp/out10_err" ]; then ok10=1; fi


fail_all=0
emit() {
  if [ "$2" -eq 1 ]; then
    printf '%s=true\n' "$1"
  else
    printf '%s=false\n' "$1"
    fail_all=1
  fi
}

emit slash_subdir_not_searched_in_path "$ok1"
emit sourcepath_off_slash_path_still_ok "$ok2"
emit missing_source_rc1_stderr_captured "$ok3"
emit set_e_aborts_on_missing_source "$ok4"
emit bash_source_resolved_full_path "$ok5"
emit relative_source_bash_source_dir "$ok6"
emit source_propagates_return_status "$ok7"
emit empty_path_fallback_vs_off "$ok8"
emit dot_entry_in_path_order "$ok9"
emit failed_source_keeps_stale_var "$ok10"

if [ "$fail_all" -ne 0 ]; then
  exit 1
fi
exit 0
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
slash_subdir_not_searched_in_path=true
sourcepath_off_slash_path_still_ok=true
missing_source_rc1_stderr_captured=true
set_e_aborts_on_missing_source=true
bash_source_resolved_full_path=true
relative_source_bash_source_dir=true
source_propagates_return_status=true
empty_path_fallback_vs_off=true
dot_entry_in_path_order=true
failed_source_keeps_stale_var=true
```

前四行围绕「斜杠路径边界」与「失败时的进程行为」。`slash_subdir_not_searched_in_path=true` 构造了一个很能说明问题的测试：文件 `subdir/onlyb.sh`（里面给 `only_b_sub` 赋值 `'B_ONLY_SUB'`）**只存在于 `binB/subdir/` 下，当前目录 `dirA/subdir/` 里没有它**，`sourcepath` 保持开启、`PATH` 第一项就是 `binB`。执行 `source subdir/onlyb.sh` 实测返回码是 `1`、`only_b_sub` 仍未被赋值（记录为 `NONE`）、捕获 stderr 的文件非空而外层脚本 stderr 干净。这和基础篇 `source lib.sh` 能从 `PATH` 找到文件形成了决定性对比：区别仅在于参数 `subdir/onlyb.sh` 里多了一个斜杠 `/`，Bash 就把它完全排除在 `PATH` 搜索之外。`sourcepath_off_slash_path_still_ok=true` 则确认反过来关掉 `sourcepath` 也不会伤到斜杠路径：执行 `shopt -u sourcepath` 后在 `dirA` 里 `source ./subdir/common.sh` 依然返回码 `0`、读到 `CWD_SUBDIR`，同时检查 `shopt -q sourcepath` 返回码非零证明选项确实处于关闭状态。

第三、第四行 `missing_source_rc1_stderr_captured=true` 与 `set_e_aborts_on_missing_source=true` 解决脚本健壮性问题。第三行在 `sourcepath` 开启下故意 `source dt_no_such_lib_file_98765.sh`，返回码精确为 `1`，重定向到 `"$tmp/in3_err"` 的内部 stderr 文件非空，而重定向外层子 shell 的 `"$tmp/out3_err"` 大小为 `0`——这正是脚本保持 「stderr=''」 的关键技巧：所有会报错的 `source` 都放进子 shell，先在最内层用 `2>"$tmp/in3_err"` 接住预期报错，子 shell 最外层再用 `2>"$tmp/out3_err"` 兜一层确保没有任何 stderr 漏到脚本进程外。第四行把 `set -e` 放进独立子 shell（注意不在外层开 `set -e`，避免测试脚本自己中止）：子 shell 开启 `set -e` 后执行 `source dt_missing_set_e_777.sh`，后面紧跟一行往 `$tmp/after_se` 写标记的命令。实测子 shell 退出码为 `1`，`$tmp/after_se` **没有被创建**，`"$tmp/se_err"` 非空——`set -e` 在 `source` 失败那一刻就终止了脚本后续指令。生产脚本里加载关键依赖要么靠 `set -e`，要么显式写 `source ... || exit 1`，不能指望「失败了下一行会自动报错提醒」。

第五、第六行核对 `$BASH_SOURCE` 的真实值，这直接决定「取源文件所在目录」写法是否可靠。`bash_source_resolved_full_path=true` 中 `binB/bss.sh` 的内容只有一行赋值 「bs_full="${BASH_SOURCE[0]}"」；我们在 `dirA` 下通过 `PATH` 搜索执行 `source bss.sh` 加载它，实测它内部看到的 `bs_full` **不是**裸字符串 `'bss.sh'`，而是解析后的完整路径 `"$tmp/binB/bss.sh"`，且 `${bs_full%/*}` 去掉最后一个斜杠及后面部分后精确等于 `"$tmp/binB"`——这说明当 `source` 通过 `PATH` 找到文件时，传给脚本的 `$0` 来源记录是找到后的实际文件路径。`relative_source_bash_source_dir=true` 则测了另一种来源：`dirA/subdir/sub/rel_ref.sh` 里写 「self_dir="${BASH_SOURCE[0]%/*}"」，我们在 `dirA` 下用相对路径 `source ./subdir/sub/rel_ref.sh` 加载它，返回码 `0` 且 `self_dir` 精确等于 `'./subdir/sub'`——保留的是你传给 `source` 的相对路径前缀形式。两段合起来给读者的实操建议是：用 `${BASH_SOURCE[0]%/*}` 定位库文件目录比假设当前工作目录可靠得多，但如果你之后要在库文件里做 `cd` 或者跨目录引用，最好在库文件开头先用 `cd "${BASH_SOURCE[0]%/*}" && pwd` 之类方式把基准目录固定成绝对路径再用。

最后四行补齐返回码传递、`PATH` 特殊取值与失败残留。`source_propagates_return_status=true` 在沙盒里分别 `source` 了只写 `return 7`、`return 3` 和只写变量赋值 「s_tag='DONE'」 的三个脚本文件，三次 `source` 返回码依次为 `7`、`3`、`0`（变量赋值为最后一个命令且成功执行）——`source` 会把被加载文件里最后一个命令的退出状态或显式 `return` 值作为自己的返回码返回，所以一个库里函数定义成功不代表最后退出码一定是你想要的 `0`（如果库文件最后一行恰好是返回非零的测试或条件判断，`source` 就会带回非零码）。`empty_path_fallback_vs_off=true` 对比了两种「找不到」逻辑：在 `sourcepath` 开启下把 `PATH` 设成空字符串 `""` 再 `source lib.sh`，因为 `PATH` 里搜不到任何目录，Bash 回退当前目录成功读到 `CUR_DIR`（返回码 `0`）；而把 `sourcepath` 关掉、`PATH` 设成 `binB` 去 `emptydir` 里 `source lib.sh`，则直接返回码 `1` 且 stderr 非空。`dot_entry_in_path_order=true` 验证 `PATH` 里的 `.` 没有任何特殊豁免：设 「PATH=".:$tmp/binB"」 时 `.` 在最左先命中当前目录得到 `CUR_DIR`，改成 「PATH="$tmp/binB:."」 后 `binB` 排在前面就优先得到 `PATH_B`。最后 `failed_source_keeps_stale_var=true` 演示脏变量风险闭环：预置 「cfg_val='OLD'」，执行失败的 `source dt_missing_cfg_999.sh` 后返回码为 `1` 且 `cfg_val` 仍是旧值 `'OLD'`；随后用 `if source lib.sh; then cond_tag='yes'; fi` 条件形式加载存在的库，`cond_tag` 变成 `'yes'` 且 `src_tag` 更新为 `PATH_B`——用 `if` 包住 `source` 还能避免在开启 `set -e` 的外层脚本里触发立即退出，是写可恢复加载逻辑的标准姿势。

## 注意事项与适用边界

- `sourcepath` 开启时 `PATH` 里同名文件会盖过当前目录同名文件；在权限宽松或多人共享的目录与 `PATH` 下裸写 `source lib.sh` 有加载到不可信脚本的安全风险。
- 关闭 `sourcepath` 后裸文件名只查当前目录，不会回退搜索 `PATH`；需要稳定加载指定位置文件时最通用的做法仍是写带 `/` 的路径。
- `source` 在当前 Shell 环境内执行（会修改调用者变量），子 shell `( ... )` 能隔离 `shopt` 与 `PATH` 改动，但子 shell 内 `source` 产生的变量也不会传回父 shell。
- 脚本在 Bash 5.3.20 与 Git Bash 5.2.26 双端逐字节验证一致；dash 等其他 POSIX Shell 不支持 `sourcepath` 这一 shopt 语义。

