---
title: Bash set -r 受限模式与重定向边界实测
slug: bash-set-r-restricted-mode-redirection-scope
summary: set -r 禁写重定向与改 PATH 但放行纯输入读取和斜杠参数，set +r 无法自解
category: bash-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-08-18'
publishedAt: '2026-08-18'
tags:
- bash
- shell
- restricted
- redirection
- options
---

在 Bash 脚本内部用 `set -r` 开启受限模式后，写入型重定向、`cd` 和带斜杠的命令名会被直接拦下，但纯输入重定向 `<` 和普通命令短名依然可用。

`set -r` 是受限 shell 模式在脚本内部的开启方式，开启后当前 shell 的选项字符串 `$-` 中会多出字符 `r`。它限制的是 shell 自身的部分行为：不能跳转工作目录，不能用输出或读写型重定向打开外部文件，不能给 `PATH`、`SHELL`、`ENV`、`BASHOPTS`、`SHELLOPTS` 这几个特殊变量重新赋值或取消设置，不能执行命令名里带斜杠 `/` 的外部路径，也不能在受限状态里用 `set +r` 解锁自己。但输入方向的 `<` 重定向、here-string、heredoc 以及通过 `PATH` 查找到的普通命令名 `cat` 都照样能跑。理解「防写不防读」这条分界线，是用好它的前提。

这篇的测试方法本身比知识点更容易踩坑，先把铁律讲在前面：所有预期会失败的受限测试都写成 `( set -r; 被测命令 ) >"$tmp/o" 2>"$tmp/e"` 的形式——把 stdout 和 stderr 重定向写在右括号外面，由外层非受限 shell 先建好输出文件。如果把输出重定向写进括号里放在 `set -r` 后面，重定向本身就是被禁对象，命令还没执行就被重定向失败截停了。只有测 `<` 输入重定向时要把 `<` 留在括号内，因为它本身是被测对象。本篇所有断言都在 Bash 5.3.20（Cygwin）与 Git Bash 5.2.26（MSYS）双端跑通且逐字节一致。

安全性方面必须丑话说在前头：`set -r` 只是 shell 内建层的行为约束，绝不是对抗恶意代码的安全沙箱。它仍允许按命令短名运行 `PATH` 里的外部工具、允许读取本用户有权限读取的文件，所以生产环境隔离不可信代码必须依靠独立低权限用户、容器、文件系统权限与系统调用过滤等操作系统级隔离。下面所有表格和脚本解读，都以精确返回码（被拦截项几乎全部是 1）与临时文件是否被创建或截断为准。

## 操作与核心参数

核心代码先准备带哨兵内容 `KEEP_DATA` 的已有文件、输入文件和子目录，随后在非受限外层逐项验证 `set -r` 子 shell 的行为：普通基线写入、`cd`、对已有文件的覆盖尝试、新建文件写入、输入重定向 `<` 读取、`PATH` 赋值、`$-` 标志与 `set +r` 自解尝试，最后跑短名 `cat`。所有输出捕获文件都放在临时目录里并由 trap 自动清理。

读结果时注意第一组覆盖测试那一行：虽然脚本想把 `NEW` 写进已有文件，返回码字段是 1，文件内容字段依然是 `KEEP_DATA`，错误信息非空标记为 1。再看输入读取那一行返回码为 0、读到 `HELLO_LINE` 且 stderr 字节数为 0——输出重定向拦截与输入重定向放行并排对照，结论一目了然。

```bash
export LC_ALL=C
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
printf 'KEEP_DATA' > "$tmp/keep.txt"
printf 'HELLO_LINE\n' > "$tmp/in.txt"
mkdir -p "$tmp/sub"
printf 'test' > "$tmp/normal.txt"
echo "baseline_write_ok=1"
( set -r; cd "$tmp/sub" ) >"$tmp/o_cd" 2>"$tmp/e_cd"
rc_cd=$?
echo "cd_rc=$rc_cd"
( set -r; printf 'NEW' > "$tmp/keep.txt" ) >"$tmp/o_gt" 2>"$tmp/e_gt"
rc_gt=$?
e_gt_flag=0
[[ -s "$tmp/e_gt" ]] && e_gt_flag=1
echo "gt_rc=$rc_gt keep_content=$(<"$tmp/keep.txt") err_nonempty=$e_gt_flag"
( set -r; printf 'NEW' > "$tmp/fresh.txt" ) >"$tmp/o_new" 2>"$tmp/e_new"
rc_new=$?
exists=0
[[ -e "$tmp/fresh.txt" ]] && exists=1
echo "gt_new_rc=$rc_new fresh_exists=$exists"
( set -r; read -r line < "$tmp/in.txt"; printf '%s' "$line" ) >"$tmp/o_lt" 2>"$tmp/e_lt"
rc_lt=$?
e_lt_bytes=$(wc -c < "$tmp/e_lt" | tr -d ' ')
echo "lt_rc=$rc_lt lt_out=$(<"$tmp/o_lt") lt_err_bytes=$e_lt_bytes"
( set -r; PATH="/tmp" ) >"$tmp/o_p" 2>"$tmp/e_p"
rc_p=$?
echo "path_rc=$rc_p"
flags_in=$( ( set -r; printf '%s' "$-" ) 2>"$tmp/e_f" )
echo "dash_r_present=$([[ "$flags_in" == *r* ]] && echo 1 || echo 0)"
res=$( ( set -r; set +r; printf '%s:' "$?"; cd "$tmp/sub"; printf '%s' "$?" ) 2>"$tmp/e_u" )
echo "unlock_rcs=$res"
cat_out=$( ( set -r; cat "$tmp/in.txt" ) 2>"$tmp/e_c" )
echo "bare_cat_out=$cat_out"
```

| 双端实测返回码与副作用 | 受限模式下的判定规则 | 双端实测返回码与副作用 |
|---|---|---|
| `set -r` 开启受限模式 | 在当前 shell 或子 shell 内开启短选项 r，写入标志到 `$-` | 子 shell 内 `$-` 含 r，外层不受影响；`set -o` 列表里没有 restricted 行 |
| `set -o restricted` 与 `shopt -s restricted` | 误把 restricted 当 `-o` 长选项名或 shopt 选项名的写法 | `set -o restricted` 返回码 2 报 invalid option name；shopt 写法同样返回非零 |
| 常规三种写文件重定向符号的写法对照 | 以写入、追加或大于号竖线强覆盖方式打开外部文件均被拦截 | 返回码全部为 1、stderr 非空，目标文件不创建；已有文件不被截断 |
| 读写与 fd 重定向 `<>`、`2>`、`exec 3>` | 读写双向打开、标准错误写文件、自定义文件描述符写重定向 | 实测全部返回码 1、目标文件不创建；合并输出重定向写法同样返回 1 |
| 输入重定向 `<`、`<<<` 与 heredoc | 纯从外部或内联文本读取数据进入命令 stdin 的重定向 | `<` 读入一行返回 0 且 stderr 0 字节；here-string 与 heredoc 均返回 0 |
| 特殊变量赋值、`unset` 与 `export` | 保护 `PATH`、`SHELL`、`ENV`、`BASHOPTS`、`SHELLOPTS` 不被改写 | 赋值（含原值赋回）、`unset` 与 `export` 改 `PATH` 全部返回 1；`IFS` 可改 |
| 命令名含斜杠 `/` 对比不含斜杠 | 拦截命令名（第 0 个词）里的斜杠路径，参数里的斜杠路径不管 | 绝对路径脚本和带斜杠 cat 路径返回 1 未执行；短名 cat 带文件参数返回 0 |
| `set +r` 尝试关闭受限 | 试图在当前受限 shell 内关闭 r 标志 | 返回码 1 且后续 `cd` 仍返回 1；退出子 shell 回到外层是唯一解除方式 |

## 给高风险维护脚本加防误覆盖保护区

假设你维护一组生产文件服务器的运维辅助脚本，里面有一段「读取输入参数并调用固定工具做检查」的逻辑。团队担心新人改脚本时手滑把输出路径写错成线上已有的数据文件，或者误敲一行 `cd` 把后续相对路径操作引到错误目录，于是考虑在脚本局部段落用 `( set -r; ... )` 开一个受限子 shell，让这段脚本只能读配置输入、调用固定短名工具，不能往磁盘乱写文件。在动手写之前，必须先明确两个预期：第一，受限子 shell 里不能直接写 `echo` 加输出重定向落盘中间结果，因为它连临时文件都创建不了；第二，它依然能调用外部工具读文件，所以它防的是脚本自身的误操作和意外覆盖，不是用来困住蓄意作恶的人。

正确的落地结构是把「文件准备」和「受限执行」分成两层。外层非受限 shell 先做好一切需要写磁盘的前置工作：用 `mktemp -d` 建好临时目录、预先把输入数据写到 `$tmp/input.txt`、把允许执行的工具路径提前确认在 `PATH` 里，再进入 `( set -r; ... )` 子 shell。在子 shell 内部只写纯命令逻辑：用 `read` 配合 `<` 从输入文件读参数，调用短名工具处理数据，处理后的结果通过子 shell 的 stdout 管道或变量传给外部——外面的调用方再用外层非受限 shell 的重定向接住标准输出和错误输出（例如外层重定向到 `$tmp/result.txt` 与 `$tmp/err.txt`）。这样需要落盘的文件全部由外层打开，子 shell 内没有任何一个输出重定向触发受限错误。

在把这类受限块合入生产前，建议按本篇测试矩阵做一次自检脚本验证四件事并核对预期结果。其一，基线对照组（不开 `set -r`）在同一临时目录里 `cd` 和输出写入都返回 0，证明目录和路径本身没问题；其二，受限组执行 `cd`、对含哨兵内容的已有文件做覆盖写入、给 `PATH` 赋值、以及按绝对路径执行辅助脚本，返回码必须全部为 1 且哨兵文件内容逐字节不变；其三，受限组执行 `<` 读取输入与短名 `cat` 读取，返回码必须为 0 且输出内容精确等于预期字符串；其四，受限组内执行 `set +r` 后再 `cd` 仍返回 1，而退出子 shell 后外层紧接着执行 `cd` 或写文件立刻恢复 0。写脚本时还有一个小细节：子 shell 返回后要在紧挨着的下一行立刻用变量接住 `$?`，不要先做文件大小判断再打印 `$?`，否则接到的会是中间测试命令的返回码。全篇沙盒脚本本身就严格遵循这条纪律，所以十组返回码没有一个是被中间命令覆盖过的假值。全部符合后，用 `trap` 清理临时目录并显式切回原工作目录，确保脚本结束后不留下残留文件，外层脚本本身的 stderr 保持完全干净。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
export LC_ALL=C
orig_pwd="$PWD"
tmp="$(mktemp -d)"
trap 'cd "$orig_pwd" >/dev/null 2>&1; rm -rf -- "$tmp"' EXIT

printf 'READ_OK_LINE\n' > "$tmp/in.txt"
mkdir -p "$tmp/subdir"
printf '#!/usr/bin/env bash\nprintf "EXT_SCRIPT_RAN"\n' > "$tmp/myscript.sh"
chmod +x "$tmp/myscript.sh"

k1=0
( cd "$tmp/subdir" && printf 'in_sub' ) >"$tmp/o_base_cd" 2>"$tmp/e_base_cd"
rc_base_cd=$?
( printf 'testme' > "$tmp/base_file.txt" ) >"$tmp/o_base_w" 2>"$tmp/e_base_w"
rc_base_w=$?
if [[ "$rc_base_cd" -eq 0 && "$rc_base_w" -eq 0 && ! -s "$tmp/e_base_cd" && ! -s "$tmp/e_base_w" && "$(<"$tmp/base_file.txt")" == "testme" && "$(<"$tmp/o_base_cd")" == "in_sub" ]]; then
  k1=1
fi

k2=0
( set -r; cd "$tmp/subdir" ) >"$tmp/o_cd" 2>"$tmp/e_cd"
rc_cd=$?
if [[ "$rc_cd" -eq 1 && -s "$tmp/e_cd" && -d "$tmp/subdir" ]]; then
  k2=1
fi

k3=0
( set -r; printf 'abc' > "$tmp/r_file" ) >"$tmp/o_gt" 2>"$tmp/e_gt"
rc_gt=$?
if [[ "$rc_gt" -eq 1 && ! -e "$tmp/r_file" && -s "$tmp/e_gt" ]]; then
  k3=1
fi

k4=0
printf 'KEEP_DATA' > "$tmp/existing.txt"
( set -r; printf 'EVIL' > "$tmp/existing.txt" ) >"$tmp/o_keep" 2>"$tmp/e_keep"
rc_keep=$?
if [[ "$rc_keep" -eq 1 && "$(<"$tmp/existing.txt")" == "KEEP_DATA" && -s "$tmp/e_keep" ]]; then
  k4=1
fi

k5=0
( set -r; printf 'abc' >> "$tmp/r_file2" ) >"$tmp/o_gtgt" 2>"$tmp/e_gtgt"
rc_gtgt=$?
( set -r; printf 'x' >| "$tmp/r_file_pipe" ) >"$tmp/o_pgt" 2>"$tmp/e_pgt"
rc_pgt=$?
( set -r; read -r rw_line <> "$tmp/in.txt" ) >"$tmp/o_rw" 2>"$tmp/e_rw"
rc_rw=$?
if [[ "$rc_gtgt" -eq 1 && ! -e "$tmp/r_file2" && -s "$tmp/e_gtgt" \
   && "$rc_pgt" -eq 1 && ! -e "$tmp/r_file_pipe" && -s "$tmp/e_pgt" \
   && "$rc_rw" -eq 1 && -s "$tmp/e_rw" && "$(<"$tmp/in.txt")" == "READ_OK_LINE" ]]; then
  k5=1
fi

k6=0
( set -r; read -r line < "$tmp/in.txt"; printf '%s' "$line" ) >"$tmp/o_lt" 2>"$tmp/e_lt"
rc_lt=$?
if [[ "$rc_lt" -eq 0 && "$(<"$tmp/o_lt")" == "READ_OK_LINE" && ! -s "$tmp/e_lt" ]]; then
  k6=1
fi

k7=0
( set -r; PATH="/nonexistent_bin_dir" ) >"$tmp/o_v1" 2>"$tmp/e_v1"
rc_v1=$?
( set -r; SHELL="/bin/sh" ) >"$tmp/o_v2" 2>"$tmp/e_v2"
rc_v2=$?
( set -r; ENV="/tmp/evil_env" ) >"$tmp/o_v3" 2>"$tmp/e_v3"
rc_v3=$?
( set -r; BASHOPTS="checkhash" ) >"$tmp/o_v4" 2>"$tmp/e_v4"
rc_v4=$?
( set -r; SHELLOPTS="errexit" ) >"$tmp/o_v5" 2>"$tmp/e_v5"
rc_v5=$?
if [[ "$rc_v1" -eq 1 && "$rc_v2" -eq 1 && "$rc_v3" -eq 1 && "$rc_v4" -eq 1 && "$rc_v5" -eq 1 \
   && -s "$tmp/e_v1" && -s "$tmp/e_v2" && -s "$tmp/e_v3" && -s "$tmp/e_v4" && -s "$tmp/e_v5" ]]; then
  k7=1
fi

k8=0
( set -r; "$tmp/myscript.sh" ) >"$tmp/o_sc" 2>"$tmp/e_sc"
rc_sc=$?
( set -r; cat "$tmp/in.txt" ) >"$tmp/o_cat" 2>"$tmp/e_cat"
rc_cat=$?
if [[ "$rc_sc" -eq 1 && ! -s "$tmp/o_sc" && -s "$tmp/e_sc" && "$rc_cat" -eq 0 && "$(<"$tmp/o_cat")" == "READ_OK_LINE" && ! -s "$tmp/e_cat" ]]; then
  k8=1
fi

k9=0
esc_res=$( ( set -r; set +r; printf '%s:' "$?"; cd "$tmp/subdir"; printf '%s' "$?" ) 2>"$tmp/e_sp" )
( cd "$tmp/subdir" && printf 'outer_ok' ) >"$tmp/o_outer" 2>"$tmp/e_outer"
rc_outer=$?
if [[ "$esc_res" == "1:1" && -s "$tmp/e_sp" && "$rc_outer" -eq 0 && "$(<"$tmp/o_outer")" == "outer_ok" && "$-" != *r* ]]; then
  k9=1
fi

k10=0
flags_in=$( ( set -r; printf '%s' "$-" ) 2>"$tmp/e_fi" )
set -o > "$tmp/seto.txt" 2>"$tmp/e_so"
rc_so=$?
has_restricted_line=0
while IFS= read -r sline; do
  case "$sline" in
    restricted*) has_restricted_line=1 ;;
  esac
done < "$tmp/seto.txt"
if [[ "$flags_in" == *r* && "$-" != *r* && "$rc_so" -eq 0 && "$has_restricted_line" -eq 0 && ! -s "$tmp/e_fi" ]]; then
  k10=1
fi

results=(
  "baseline_nonrestricted_ok:$k1"
  "cd_blocked_rc1:$k2"
  "gt_new_file_not_created:$k3"
  "gt_existing_not_truncated:$k4"
  "gtgt_pipegt_rwgt_blocked:$k5"
  "lt_input_allowed:$k6"
  "protected_vars_assign_rc1:$k7"
  "slash_cmd_rejected_bare_cmd_ok:$k8"
  "set_plus_r_cannot_unlock:$k9"
  "flags_and_set_o_list:$k10"
)

cd "$orig_pwd" || exit 1
rm -rf -- "$tmp"
trap - EXIT
[[ ! -e "$tmp" ]] || exit 1

for item in "${results[@]}"; do
  key="${item%%:*}"
  val="${item##*:}"
  if [[ "$val" != "1" ]]; then
    exit 1
  fi
done

for item in "${results[@]}"; do
  key="${item%%:*}"
  printf '%s=true\n' "$key"
done
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
baseline_nonrestricted_ok=true
cd_blocked_rc1=true
gt_new_file_not_created=true
gt_existing_not_truncated=true
gtgt_pipegt_rwgt_blocked=true
lt_input_allowed=true
protected_vars_assign_rc1=true
slash_cmd_rejected_bare_cmd_ok=true
set_plus_r_cannot_unlock=true
flags_and_set_o_list=true
```

![Bash set -r 受限模式与重定向边界实测 终端实测输出截图](/images/bash-set-r-restricted-mode-redirection-scope-output.png)

基础脚本十行全部通过，每一行都是先在独立子 shell 或临时文件环境里实测、再收集成布尔值输出的结果。`baseline_nonrestricted_ok=true` 是非受限基线：不开 `set -r` 的对照子 shell 执行 `cd` 到子目录打印字符串返回 0 且无 stderr，另一个非受限子 shell 做输出写入也返回 0 且文件内容精确为 `testme`。先立这个基线非常重要，它排除了「路径写错、目录不存在」这类环境因素，确保后面看到的返回码 1 确实来自受限模式而不是路径本身坏了。

第二到第五行验证输出与目录跳转的封锁矩阵。`cd_blocked_rc1=true` 测出 `cd` 返回码精确为 1、stderr 非空且目标子目录依然存在（只是不能跳进去）。`gt_new_file_not_created=true` 测出大于号新建重定向返回 1、目标文件根本没有被创建、stderr 非空。`gt_existing_not_truncated=true` 是全篇含金量最高的一项保护证据：先用外层预写 9 个字符的 `KEEP_DATA` 哨兵文件，再在受限子 shell 里用大于号重定向尝试覆盖写入 `EVIL`，结果返回码为 1、文件内容读回来仍然是原封不动的 `KEEP_DATA`、stderr 非空。这说明受限检查发生在 shell 调用系统调用打开并截断文件之前——不是「先清空文件再拒绝写内容」，而是连打开文件这一步都没有发生，所以不存在文件被清成 0 字节再报错的危险窗口。`gtgt_pipegt_rwgt_blocked=true` 把另外三种写入型重定向一次测齐：追加 `>>`、大于号加竖线的强制覆盖形式、读写双向 `<>` 全部返回 1、stderr 非空，前两种的目标文件未创建，`<>` 作用的已有输入文件内容也没被改动。

第六行 `lt_input_allowed=true` 构成最鲜明的反差：在受限子 shell 内执行 `read -r line` 配输入重定向 `<` 再 `printf` 出来，stdout 捕获文件放在子 shell 外面，返回码精确为 0、读回内容精确为 `READ_OK_LINE`、stderr 字节数为 0。把第五行与第六行放在一起就得到了受限模式重定向的精确分界：凡是会写外部文件的重定向一律拒绝，单纯读外部文件的 `<` 重定向明确允许。

第七到第九行验证变量、命令路径和单向门规则。`protected_vars_assign_rc1=true` 对 `PATH`、`SHELL`、`ENV`、`BASHOPTS`、`SHELLOPTS` 五个变量分别开独立受限子 shell 赋值，五个返回码全部精确为 1 且 stderr 全部非空。`slash_cmd_rejected_bare_cmd_ok=true` 对比了可执行脚本路径与外部命令短名：在受限子 shell 里直接执行带绝对路径的可执行脚本返回 1、stdout 文件为 0 字节（证明脚本里的打印语句根本没机会运行），而执行不带斜杠的 `cat` 加输入文件参数返回 0 并精确读出 `READ_OK_LINE`、stderr 为 0。`set_plus_r_cannot_unlock=true` 在同一个受限子 shell 内连续记录 `set +r` 的返回码和紧接着 `cd` 的返回码，拼出的结果精确是 `1:1`，stderr 非空，同时外层 shell 的 `$-` 不含 `r`、外层写文件和跳转完全正常。

最后一行 `flags_and_set_o_list=true` 验证开启后 `$-` 字符串含字符 `r`（未开启时不含），且 `set -o` 打印出来的长选项列表里没有任何以 `restricted` 开头的行。这里顺便说一个测试工程细节：我们所有 stderr 断言都只检查「字节数大于 0」或「包含某个固定关键词」，而不去比对整行 stderr 文本——因为 Bash 报错前缀里会带上当前脚本文件名或路径，Cygwin 的 Bash 5.3.20 和 MSYS 的 Git Bash 5.2.26 在路径格式（盘符路径或 POSIX 挂载路径）和行号前缀上不完全相同，只断言稳定不变的部分才能让双端结果保持严格一致。

## 常见报错与排查对照

排查 `set -r` 相关问题，最常见的情况并不是「受限没生效」，而是测试脚本自己的重定向写在了受限作用域内部，或者误用了 `set -o` 或 `shopt` 去开启模式导致脚本报错退出。下表把典型报错文本、返回码、触发原因与修复办法一一列出：定位时先看 stderr 文件里写的是 `invalid option name`、`cannot specify` 还是 `restricted` 相关拒绝。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 报 set: restricted: invalid option name | 执行了 `set -o restricted`，restricted 不在 `set -o` 长选项列表里（返回码 2） | 改用短选项写法 `set -r` 开启，不要写长选项 restricted |
| shopt -s restricted 报非零返回与错误 | 把 restricted 当成 shopt 选项名，但它不是 shopt 选项 | 自检模式直接判断 `$-` 字符串里是否含字符 r，不用 shopt 查询 |
| 命令没执行、stderr 有重定向拒绝信息 | 把 stdout 或 stderr 重定向写在了 `set -r` 后面的子 shell 内部 | 写成括号内只放 set 与命令、括号外写输出和错误重定向的形式 |
| 连 `>/dev/null` 都失败且返回 1 | 误以为丢弃输出用的 `>/dev/null` 特殊，在受限子 shell 里写了重定向 | 把丢弃输出用的重定向也移到受限子 shell 外面由外层非受限 shell 执行 |
| 报 restricted: cannot specify 类斜杠错误 | 在受限 shell 里执行了含 `/` 的命令名（绝对路径或相对路径） | 需要调用的命令用不带斜杠的短名，依赖开启前已设定的安全 `PATH` |
| 给 PATH 赋原值或 unset 也报返回码 1 | 受限模式禁止对保护变量做任何赋值或取消设置，不管新值是什么 | 在进入 `set -r` 之前把 `PATH` 和其他环境变量一次性配置好 |
| 脚本里 `set -r` 之后无法恢复返回码 0 | 试图用 `set +r` 在同一个受限 shell 里自我解锁，单向门拒绝 | 用子 shell 隔离运行受限段，靠子 shell 退出自动恢复外层状态 |
| 测试 `>` 失败后拿到假 rc 或误判内容 | 子 shell 和读取 `$?` 之间插了别的命令，覆盖了最近返回码 | 在子 shell 结束的下一行立刻用变量保存返回码再做文件检查 |

## 深挖 fd 重定向封锁与变量防护闭环

进阶脚本在基础矩阵之上继续推进十个更细的实验：为什么 `set -o restricted` 返回码是 2、`2>`、`&>` 和 `exec 3>` 文件描述符重定向是否同样被禁、here-string 与 heredoc 输入是否放行、给 `PATH` 赋原值或 `unset` 是否也被拦截、普通变量 `IFS` 与普通选项 `allexport` 能否在受限态修改、`command` 和 `builtin` 前缀能否绕过 `cd` 限制、子进程 `bash -r` 与函数及嵌套子 shell 的继承关系，以及参数里的斜杠路径与命令名斜杠的区别。

这些测试全部在 Bash 5.3.20 和 Git Bash 5.2.26 上各跑通并逐字节比对一致。读输出时可以把它们归成三组逻辑：文件打开层面的写封锁有多彻底、环境变量与 shell 选项层面的防护圈到底画在哪里、以及「命令名不能带斜杠」这条规则如何与 `PATH` 锁定配合形成闭环。

```bash
export LC_ALL=C
orig_pwd="$PWD"
tmp="$(mktemp -d)"
trap 'cd "$orig_pwd" >/dev/null 2>&1; rm -rf -- "$tmp"' EXIT

printf 'READ_OK_LINE\n' > "$tmp/in.txt"
mkdir -p "$tmp/subdir"
printf '#!/usr/bin/env bash\nprintf "EXT_SCRIPT_RAN"\n' > "$tmp/myscript.sh"
chmod +x "$tmp/myscript.sh"

k1=0
( set -o restricted ) >"$tmp/o_inv" 2>"$tmp/e_inv"
rc_inv=$?
( shopt -s restricted ) >"$tmp/o_sh" 2>"$tmp/e_sh"
rc_sh=$?
inv_txt="$(<"$tmp/e_inv")"
if [[ "$rc_inv" -eq 2 && "$inv_txt" == *"restricted: invalid option name"* && "$rc_sh" -ne 0 && -s "$tmp/e_sh" ]]; then
  k1=1
fi

k2=0
( set -r; printf 'err' 2>"$tmp/dyn_e2" ) >"$tmp/o_r2" 2>"$tmp/e_r2"
rc_r2=$?
( set -r; printf 'both' &>"$tmp/dyn_both" ) >"$tmp/o_rb" 2>"$tmp/e_rb"
rc_rb=$?
( set -r; exec 3>"$tmp/fd3.txt" ) >"$tmp/o_fd" 2>"$tmp/e_fd"
rc_fd=$?
if [[ "$rc_r2" -eq 1 && ! -e "$tmp/dyn_e2" && -s "$tmp/e_r2" \
   && "$rc_rb" -eq 1 && ! -e "$tmp/dyn_both" && -s "$tmp/e_rb" \
   && "$rc_fd" -eq 1 && ! -e "$tmp/fd3.txt" && -s "$tmp/e_fd" ]]; then
  k2=1
fi

k3=0
( set -r; read -r hx <<< 'herestr'; printf '%s' "$hx" ) >"$tmp/o_hs" 2>"$tmp/e_hs"
rc_hs=$?
(
  set -r
  read -r l1 l2 <<'EOF'
lineA lineB
EOF
  printf '%s|%s' "$l1" "$l2"
) >"$tmp/o_hd" 2>"$tmp/e_hd"
rc_hd=$?
if [[ "$rc_hs" -eq 0 && "$(<"$tmp/o_hs")" == "herestr" && ! -s "$tmp/e_hs" \
   && "$rc_hd" -eq 0 && "$(<"$tmp/o_hd")" == "lineA|lineB" && ! -s "$tmp/e_hd" ]]; then
  k3=1
fi

k4=0
( set -r; unset PATH ) >"$tmp/o_u1" 2>"$tmp/e_u1"
rc_u1=$?
( set -r; unset SHELL ) >"$tmp/o_u2" 2>"$tmp/e_u2"
rc_u2=$?
( set -r; export PATH=/tmp ) >"$tmp/o_u3" 2>"$tmp/e_u3"
rc_u3=$?
( set -r; PATH="$PATH" ) >"$tmp/o_u4" 2>"$tmp/e_u4"
rc_u4=$?
if [[ "$rc_u1" -eq 1 && "$rc_u2" -eq 1 && "$rc_u3" -eq 1 && "$rc_u4" -eq 1 \
   && -s "$tmp/e_u1" && -s "$tmp/e_u2" && -s "$tmp/e_u3" && -s "$tmp/e_u4" ]]; then
  k4=1
fi

k5=0
( set -r; IFS=','; printf '%s' "$IFS" ) >"$tmp/o_ifs" 2>"$tmp/e_ifs"
rc_ifs=$?
flags_a=$( ( set -r; set +o allexport; printf '%s' "$-" ) 2>"$tmp/e_sa" )
rc_sa=$?
if [[ "$rc_ifs" -eq 0 && "$(<"$tmp/o_ifs")" == "," && ! -s "$tmp/e_ifs" \
   && "$rc_sa" -eq 0 && "$flags_a" == *r* && "$flags_a" != *a* ]]; then
  k5=1
fi

k6=0
( set -r; command cd "$tmp/subdir" ) >"$tmp/o_cc" 2>"$tmp/e_cc"
rc_cc=$?
( set -r; builtin cd "$tmp/subdir" ) >"$tmp/o_bc" 2>"$tmp/e_bc"
rc_bc=$?
( set -r; cd() { builtin cd "$1"; }; cd "$tmp/subdir" ) >"$tmp/o_fc" 2>"$tmp/e_fc"
rc_fc=$?
if [[ "$rc_cc" -eq 1 && -s "$tmp/e_cc" && "$rc_bc" -eq 1 && -s "$tmp/e_bc" && "$rc_fc" -eq 1 && -s "$tmp/e_fc" ]]; then
  k6=1
fi

k7=0
printf '#!/usr/bin/env bash\nif [[ "$-" == *r* ]]; then printf "CHILD_R_OK"; else printf "BAD_FLAGS"; exit 9; fi\n' > "$tmp/child_r.sh"
printf '#!/usr/bin/env bash\nif [[ "$-" != *r* ]] && cd "$1" 2>/dev/null; then printf "CHILD_PLAIN_OK"; else printf "BAD_PLAIN"; exit 9; fi\n' > "$tmp/child_plain.sh"
bash --noprofile --norc -r "$tmp/child_r.sh" >"$tmp/o_cr" 2>"$tmp/e_cr"
rc_cr=$?
bash --noprofile --norc "$tmp/child_plain.sh" "$tmp/subdir" >"$tmp/o_cp" 2>"$tmp/e_cp"
rc_cp=$?
if [[ "$rc_cr" -eq 0 && "$(<"$tmp/o_cr")" == "CHILD_R_OK" && ! -s "$tmp/e_cr" \
   && "$rc_cp" -eq 0 && "$(<"$tmp/o_cp")" == "CHILD_PLAIN_OK" ]]; then
  k7=1
fi

k8=0
( set -r; fn_cd() { cd "$tmp/subdir"; }; fn_cd ) >"$tmp/o_f1" 2>"$tmp/e_f1"
rc_f1=$?
( set -r; ( cd "$tmp/subdir" ) ) >"$tmp/o_f2" 2>"$tmp/e_f2"
rc_f2=$?
( set -r; ( set +r ) ) >"$tmp/o_f3" 2>"$tmp/e_f3"
rc_f3=$?
if [[ "$rc_f1" -eq 1 && -s "$tmp/e_f1" && "$rc_f2" -eq 1 && -s "$tmp/e_f2" && "$rc_f3" -eq 1 && -s "$tmp/e_f3" ]]; then
  k8=1
fi

k9=0
( set -r; cat "$tmp/in.txt" ) >"$tmp/o_arg" 2>"$tmp/e_arg"
rc_arg=$?
( set -r; /usr/bin/cat "$tmp/in.txt" ) >"$tmp/o_abs" 2>"$tmp/e_abs"
rc_abs=$?
if [[ "$rc_arg" -eq 0 && "$(<"$tmp/o_arg")" == "READ_OK_LINE" && ! -s "$tmp/e_arg" \
   && "$rc_abs" -eq 1 && ! -s "$tmp/o_abs" && -s "$tmp/e_abs" ]]; then
  k9=1
fi

k10=0
( set -r; cd "$tmp/subdir" ) >"$tmp/o_s1" 2>"$tmp/e_s1"
rc_s1=$?
( set -r; printf 'z' > "$tmp/nope.txt" ) >"$tmp/o_s2" 2>"$tmp/e_s2"
rc_s2=$?
( cd "$tmp/subdir" && printf 'outer_alive' ) >"$tmp/o_after" 2>"$tmp/e_after"
rc_after=$?
if [[ "$rc_s1" -eq 1 && "$rc_s2" -eq 1 && "$rc_after" -eq 0 && "$(<"$tmp/o_after")" == "outer_alive" && ! -s "$tmp/e_after" && "$-" != *r* ]]; then
  k10=1
fi

results=(
  "set_o_restricted_invalid_option:$k1"
  "stderr_and_fd_output_redir_also_blocked:$k2"
  "heredoc_and_herestring_input_allowed:$k3"
  "unset_and_export_protected_vars_blocked:$k4"
  "unprotected_var_and_set_option_allowed:$k5"
  "command_and_builtin_cd_still_blocked:$k6"
  "child_bash_dash_r_flag:$k7"
  "nested_subshell_and_function_inherit:$k8"
  "slash_arg_allowed_slash_cmd_rejected:$k9"
  "one_way_door_outer_unaffected:$k10"
)

cd "$orig_pwd" || exit 1
rm -rf -- "$tmp"
trap - EXIT
[[ ! -e "$tmp" ]] || exit 1

for item in "${results[@]}"; do
  val="${item##*:}"
  if [[ "$val" != "1" ]]; then
    exit 1
  fi
done

for item in "${results[@]}"; do
  key="${item%%:*}"
  printf '%s=true\n' "$key"
done
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
set_o_restricted_invalid_option=true
stderr_and_fd_output_redir_also_blocked=true
heredoc_and_herestring_input_allowed=true
unset_and_export_protected_vars_blocked=true
unprotected_var_and_set_option_allowed=true
command_and_builtin_cd_still_blocked=true
child_bash_dash_r_flag=true
nested_subshell_and_function_inherit=true
slash_arg_allowed_slash_cmd_rejected=true
one_way_door_outer_unaffected=true
```

第一行 `set_o_restricted_invalid_option=true` 把两个常见误开法一次性测死：执行 `( set -o restricted )` 并把 stderr 重定向到外层文件后，返回码精确是 2，错误文本中包含 `restricted: invalid option name`；而 `( shopt -s restricted )` 同样返回非零码且 stderr 非空。这正好对应基础脚本第十行看到的 `set -o` 列表里没有 `restricted` 行这一事实：虽然短字母 `r` 是合法选项字母，但 `restricted` 没有被注册进长选项名表，所以 `-o` 方式拒绝识别它。如果你要在脚本里探测当前是不是受限 shell，唯一可靠的内建方法就是检查 `$-` 是否包含字符 `r`。

第二、三行补全文件重定向矩阵里最容易漏掉的两块。`stderr_and_fd_output_redir_also_blocked=true` 验证：把标准错误重定向到文件（`2>`）、合并输出与错误的 `&>`、以及用 `exec 3>` 打开任意自定义文件描述符写目标——这三种写法在 `set -r` 下全部返回码为 1，且各自的目标文件完全没有被创建，外层捕获的错误文件非空。这说明受限拦截看的是「以写方式打开文件描述符到外部文件」这个行为本身，而不只针对标准输出 fd 1。`heredoc_and_herestring_input_allowed=true` 则证明输入侧完全对称放开：here-string `<<<` 读取字符串返回 0 且输出精确为 `herestr`、stderr 0 字节；带引号的 heredoc 配合 `read -r` 读入 `lineA` 和 `lineB` 两个词，两个变量分别精确等于这两个字符串，返回 0 且 stderr 0 字节。

第四、五行画出变量与选项防护圈的精确边界。`unset_and_export_protected_vars_blocked=true` 做了四个相邻测试并全部返回 1、stderr 非空：`unset PATH`、`unset SHELL`、`export` 修改 `PATH` 值以及把 `PATH` 赋成它自己当前的值——连值都没改的原样赋值也被拒绝，说明 shell 检查的是「是否对受保护变量名执行了赋值动作」，并不比较新旧值是否相等。`unprotected_var_and_set_option_allowed=true` 紧接着证明这个防护圈不是把 shell 冻住：普通变量 `IFS` 赋逗号返回 0 且读到 `,`、stderr 为 0；在受限态执行 `set +o allexport` 修改普通长选项返回 0，随后打印的 `$-` 里依然含有 `r`（受限标志没被顺带改掉）且不含 `a`（allexport 短标志成功清掉）。把这两行连起来理解，就能看出为什么普通变量能改而 `BASHOPTS`、`SHELLOPTS` 不能改：后者是 shell 选项在环境变量与父子进程之间传递状态的载体，放任修改会破坏选项状态的稳定性。

第六到第八行验证绕过尝试与子 shell 继承。`command_and_builtin_cd_still_blocked=true` 分别用 `command cd`、`builtin cd` 以及先定义同名包装函数再调用 `cd` 三种方式尝试切目录，返回码全部为 1 且 stderr 非空——限制检查在 `cd` 内建命令自身的执行路径里，套一层 `command`、`builtin` 或自定义函数壳子都绕不过去。`child_bash_dash_r_flag=true` 在外层非受限环境启动两个子进程：一个传 `-r` 命令行参数启动子 `bash`，子脚本检查 `$-` 含 `r` 并打印固定标记后返回 0；另一个不带 `-r` 启动子 `bash`，子脚本确认 `$-` 不含 `r` 且能 `cd` 进目标子目录。`nested_subshell_and_function_inherit=true` 则验证受限子 shell 内部定义的函数再调用 `cd` 返回 1、受限子 shell 里再套一层子 shell 执行 `cd` 同样返回 1、甚至在嵌套子 shell 里执行 `set +r` 依然返回 1——受限标志在子 shell 和函数调用链里是原样继承的单向门。

最后两行把「防写不防读」与「不是安全沙箱」落到实处。`slash_arg_allowed_slash_cmd_rejected=true` 精确区分了斜杠出现的位置：受限子 shell 里执行 `cat "$tmp/in.txt"`，参数里明明有一长串带斜杠的路径，却返回 0、完整读出文件内容且 stderr 为 0；而命令名换成带斜杠的 `/usr/bin/cat` 后返回 1、stdout 为空且错误输出非空——拒绝发生在解析第 0 个词（命令名）的阶段，根本轮不到执行二进制文件。`one_way_door_outer_unaffected=true` 最后确认连续跑过 `cd` 失败和 `>` 失败两个受限子 shell 后，外层非受限 shell 照样能 `cd` 并写出 `outer_alive`，且 `$-` 不含 `r`。

把「禁改 `PATH`」和「禁命令名含斜杠」放在一起看，就能理解这两条规则在设计上为什么是互为表里的搭档：短名命令要靠 `PATH` 查找二进制文件，如果允许随意改 `PATH`，用户可以把一个可写目录塞进 `PATH` 最前面让 `cat` 或 `bash` 指向自己的替身程序；反过来如果允许执行带斜杠路径的命令，那不管 `PATH` 配得多干净都能直接绕过它调用任意绝对路径二进制。两者同时锁住才构成一个自洽的「只能运行预设 `PATH` 中的短名工具」边界。

顺着这个设计逻辑再往下看 `cd` 和 `ENV` 的限制，整个防护模型就更完整了。如果允许 `cd` 随意切换工作目录，即使锁住了绝对路径命令名，也可以通过先跳到某个已知工具所在目录再执行名字来扰乱依赖相对路径的脚本预期；而限制 `cd` 后，子 shell 的当前目录只能在进入受限态之前由外层定好。`ENV` 变量在类 sh 的启动语义里关系到初始化脚本路径，`SHELL` 变量记录着调用其他 shell 时的默认解释器位置，把它们一并锁死并禁止 `unset`，配合 `set +r` 单向门，就是为了防止受限环境在执行外部程序时被环境层面的隐式配置牵着走。这也解释了为什么普通变量 `IFS` 或普通选项 `allexport` 的修改没有被禁——它们不改变外部命令查找路径，也不打开写文件通道。但即便如此，这个边界依然不是安全沙箱：预设 `PATH` 里的工具只要本身具备读写文件或派生子进程的功能，就能在受限 shell 内间接完成 `set -r` 本身禁止的动作。

## 注意事项与适用边界

- `set -r` 只是 shell 内建层的行为约束而不是安全沙箱：仍允许读取文件和运行 `PATH` 里的外部工具，防恶意代码必须靠操作系统权限、容器或低权限隔离。
- 测试受限命令时 stdout/stderr 重定向必须写在受限子 shell 括号外面，连丢弃输出用的重定向或错误输出重定向写进括号内都会返回 1。
- 开启 `set -r` 后当前 shell 无法通过 `set +r` 自解（返回 1）；请始终用子 shell 隔离运行受限代码，并确保调用前已配好正确的 `PATH`。
- 脚本里调用外部工具只能用不含斜杠的短名，因为绝对路径和点斜杠形式的命令名都会被拒（返回 1）；纯 `<` 输入重定向和参数路径里的斜杠则允许。

