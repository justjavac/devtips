---
title: Bash BASH_CMDS 特殊数组与命令哈希缓存同步陷阱
slug: bash-bashcmds-hash-cache-special-assoc
summary: 实测 BASH_CMDS 赋值联动、unset 单元素失效与整组解绑退化规则。
category: bash-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-08-09'
publishedAt: '2026-08-09'
tags:
- bash
- bash-cmds
- hash-cache
- shell
- git-bash
---

想直接读写 Bash 内部的命令路径缓存表，入口是特殊关联数组 `BASH_CMDS`；但它的元素赋值、`unset` 删除、`hash` 内建和整数组解绑并不对称，踩错一个操作就会让清理逻辑悄悄失效。

Bash 默认开启 `hashall`（`set -h`）时会把通过 `PATH` 查找到的外部命令路径记进一张私有哈希表，下次执行同名裸命令时直接用缓存路径而不再逐个目录搜 `PATH`。Bash 同时把这张表映射成一个预定义的特殊关联数组变量 `BASH_CMDS`：键是命令名，值是缓存的目标路径字符串。全站已有的 `bash-hash-cache-path-type-p-command-v` 专文讲的是 `hash` 内建用法、`type -P` 与 `command -v` 的路径解析及缓存命中统计，本篇完全聚焦 `BASH_CMDS` 这个变量本身的绑定语义、删除不对称和生命周期边界，不重复命中率统计话题。

本机全部脚本和核心代码都在两套 Bash 上各自连跑多轮并逐字节比对一致：一套是 `shutil.which('bash')` 解析到的 Cygwin Bash 5.3.20（也是本地运行器执行 `.sh` 时的环境），另一套是文章核心代码本地验证所用的 `C:/Program Files/Git/bin/bash.exe`（MSYS Git Bash 5.2.26）。为了保证双端一致，测试用的辅助可执行脚本全部建在每次新建并清理的临时目录 `./bin/` 下，预期失败的命令一律把 stdout 和 stderr 重定向到临时文件后用 `$(< 文件)` 读入变量断言，打印涉及路径的格式串前把临时目录前缀替换为字面量 `TMPROOT`。

实测最反直觉的三件事先摆在这里：第一，往 `BASH_CMDS[名字]` 赋值确实立即写进命令解析器用的哈希表，甚至能让一个 `PATH` 里根本找不到的名字直接执行；但对这个数组做单元素 `unset 'BASH_CMDS[名字]'`（加不加引号都一样）返回码是 0 却什么都没删掉。第二，`unset BASH_CMDS` 只拆掉变量绑定，内部哈希表里的旧条目照样能执行；此后重新赋值重建出来的 `BASH_CMDS` 会退化成普通索引数组。第三，给 `PATH` 赋一次值（哪怕赋回它自己）会把整个缓存表清空。

## 操作与核心参数

核心代码在临时子目录 `./bc_core_demo/` 下建两个最小可执行脚本并用 `trap` 清理，演示当前 shell 直接执行外部命令会写入缓存，而命令替换 `$(...)` 里的执行不会持久回父 shell；数组元素赋值同步到 `hash -t` 并可执行，单元素 `unset` 删不掉而 `hash -d` 能删掉。

后半段验证不带下标的 `[[ -v BASH_CMDS ]]` 对键 `'0'` 的依赖，并在子 shell 中展示 `unset BASH_CMDS` 后旧哈希键仍能执行，而重新赋值的 `BASH_CMDS` 退化为普通索引数组（`declare -a`）。末尾恢复 `PATH` 并清理临时目录。

```bash
#!/usr/bin/env bash
work='./bc_core_demo'
rm -rf "$work"
mkdir -p "$work/bin" "$work/sub"
trap 'rm -rf "$work"' EXIT
printf '#!/usr/bin/env bash\nprintf "TOOL_A_OK\\n"\n' > "$work/bin/tool_a"
printf '#!/usr/bin/env bash\nprintf "TOOL_B_OK\\n"\n' > "$work/bin/tool_b"
chmod +x "$work/bin/tool_a" "$work/bin/tool_b"
td=$(cd "$work" && pwd -P)
orig_path=$PATH
export PATH="$td/bin:$orig_path"
hash -r
tool_a > "$work/a.out" 2> "$work/a.err"
printf 'direct_run: out=%s cached=%s\n' "$(< "$work/a.out")" "$([[ -v 'BASH_CMDS[tool_a]' ]] && echo yes || echo no)"
cs=$(tool_b 2>/dev/null)
printf 'cmdsub_run: out=%s parent_cached=%s\n' "$cs" "$([[ -v 'BASH_CMDS[tool_b]' ]] && echo yes || echo no)"
BASH_CMDS[myalias]="$td/bin/tool_a"
ht=$(hash -t myalias 2>/dev/null)
printf 'assign_sync: hash_t_match=%s' "$([[ "$ht" == "${BASH_CMDS[myalias]}" ]] && echo yes || echo no)"
myalias > "$work/ma.out" 2>/dev/null
printf ' exec_out=%s\n' "$(< "$work/ma.out")"
unset 'BASH_CMDS[myalias]'
printf 'elem_unset_keeps_key=%s ' "$([[ -v 'BASH_CMDS[myalias]' ]] && echo yes || echo no)"
hash -d myalias 2>/dev/null
printf 'after_hash_d_key=%s\n' "$([[ -v 'BASH_CMDS[myalias]' ]] && echo yes || echo no)"
hash -r
printf 'dash_v_empty=%s' "$([[ -v BASH_CMDS ]] && echo yes || echo no)"
BASH_CMDS['0']="$td/bin/tool_a"
printf ' dash_v_after_key0=%s\n' "$([[ -v BASH_CMDS ]] && echo yes || echo no)"
hash -d '0' 2>/dev/null
BASH_CMDS[kold]="$td/bin/tool_a"
sub_out=$( (
  unset BASH_CMDS
  declare -p BASH_CMDS >/dev/null 2>&1; dp=$?
  ko=$(kold 2>/dev/null)
  BASH_CMDS[reborn]="$td/bin/tool_b"
  d=$(declare -p BASH_CMDS 2>/dev/null)
  case "$d" in declare\ -a*) kind=a ;; *) kind=other ;; esac
  printf 'unset_dp=%s kold=%s reborn_kind=%s' "$dp" "$ko" "$kind"
) 2>/dev/null )
printf 'whole_unset_subshell: %s\n' "$sub_out"
export PATH="$orig_path"
hash -r
rm -rf "$work"
trap - EXIT
```

| 对数组视图与内部哈希表的影响 | 返回码与语法类别 | 对数组视图与内部哈希表的影响 |
|---|---|---|
| 当前 shell 直接执行不带路径的裸命令名 | 命令在 `PATH` 中找到并成功执行时返回码为 0 | 把裸命令名作为键、解析到的完整路径作为值同步写入内部哈希表与数组视图 |
| `$(cmd)` 或 `( cmd )` 子 shell 执行 | 子 shell 内命令正常执行并返回其真实退出码 | 子 shell 继承哈希表副本，但其新增或删除结果不会持久化回父进程的缓存表 |
| 给 `BASH_CMDS[k]` 赋路径值 | 键名非空且路径字符串赋值合法时返回码为 0 | 立即把键 `k` 写进内部哈希表，可用 `hash -t k` 查到并直接执行裸名 `k` |
| `unset 'BASH_CMDS[k]'` 单元素删除 | 命令本身返回码为 0（表面看似删除已成功） | 对关联数组元素是静默无效操作，数组键值与内部哈希条目都原样保留 |
| `hash -p 路径 名字` 内建调用 | 内建 `hash -p` 调用成功完成时返回码为 0 | 把指定路径与名字写入内部哈希表，同时立即在 `BASH_CMDS` 数组视图中可见 |
| `hash -d k` 与 `hash -r` | 目标键原本存在时 `hash -d` 返回码为 0 | `hash -d` 精准删除指定键并同步移除数组元素；`hash -r` 同时清空哈希表与整个数组视图 |
| 整数组 `unset BASH_CMDS` | 变量解绑动作本身执行成功并且返回码为 0 | 仅解除变量绑定，内部哈希表旧条目仍可执行；再次给 `BASH_CMDS[k]` 赋值会重建为普通索引数组 |
| `set +h` 与 `set -h` 切换 | 开关 `hashall` 选项（标志 `h`） | 关闭 `hashall` 时执行绕过缓存、新命令不缓存且 `hash -t` 返回 1；重新开启后旧缓存恢复生效 |

## CI 脚本预热命令缓存与缓存清理失效排查场景

设想你在维护一个跨平台 CI 的 Bash 构建脚本（同时在 Linux/macOS 的标准 Bash 和 Windows 上的 Git Bash、Cygwin Bash 里跑），里面为了加速重复调用自研小工具，试图预热并精细管理命令缓存。最常见的第一个坑写在脚本开头：先手动给几个命令预写缓存，然后接着写 `export PATH="/opt/my-tools/bin:$PATH"` 把工具目录加到最前面——脚本跑起来却发现刚预热的缓存全没了！原因是我们实测确认的 Bash 行为：只要给特殊变量 `PATH` 赋值（哪怕写成 `PATH="$PATH"` 值完全没变），Bash 就会作废内部命令哈希表，`BASH_CMDS` 元素计数瞬间归零、`hash -t` 对刚才的键返回 1。因此正确顺序永远是先规划并导出最终的 `PATH`，等目录结构定下来之后再去预热或查询缓存，运行中途非必要不改 `PATH`。

第二个坑出现在“先跑一遍拿版本号顺便预热缓存”的写法上：脚本写 `ver=$(mytool --version)`，紧接着用 `hash -t mytool` 或 `BASH_CMDS` 检查缓存有没有热起来，结果查到未命中。本机实测 `$(tool_two)` 和 `( tool_two )` 确实执行了目标脚本并拿到输出 `RAN_TOOL_TWO`，但回到父 shell 后 `BASH_CMDS` 里并没有 `tool_two` 键——因为命令替换和括号子 shell 都在子进程中执行，缓存写入只发生在子进程私有内存里，子进程退出即销毁。想让父进程缓存预热，必须在当前 shell 直接执行一次外部命令（例如把输出重定向到临时文件 `mytool --version > "$tmp/v.out"` 后再读文件），或者明确用 `hash -p` / `BASH_CMDS` 赋值写入。注意反过来，子 shell 里读取父进程已有的缓存是可以的：本机实测父进程先缓存 `parent_only` 后，子 shell 内 `hash -t parent_only` 能立即查到对应路径。

第三个坑是缓存失效后的清理与路径质量。很多脚本习惯写 `unset 'BASH_CMDS[old_tool]'` 以为删掉了坏缓存，然后发现后续 `old_tool` 还是执行旧路径——单元素 `unset` 在这个特殊数组上就是无效操作，返回值 0 极具迷惑性。正确清理指定键用 `hash -d 键名`（还可以一次跟多个键名批量删除），清空全部用 `hash -r`，千万不要图省事写整数组 `unset BASH_CMDS`，否则内部旧哈希还在生效，而后续你给 `BASH_CMDS` 的赋值会悄悄变成对普通索引数组下标 `'0'` 的算术覆盖。另外，手动往 `BASH_CMDS` 写值时务必写绝对路径：实测赋相对路径 `'bin/tool_one'` 在当前目录能跑，到子目录 `( cd sub && rel_c )` 就返回 127；缓存值指向不存在的幽灵路径时执行返回 127 且该坏条目依然留在缓存里不会被自动淘汰，指向目录时返回 126，指向空字符串时返回 127。排查这类问题时，先区分退出码 `126`（找到了但不可执行）和 `127`（找不到命令或路径），再用 `hash -d` 清理坏条目而不是期待 Bash 自动修正。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
#!/usr/bin/env bash

cnt_arr() {
  local n=0 k
  for k in "${!BASH_CMDS[@]}"; do n=$((n + 1)); done
  printf '%s' "$n"
}

is_assoc() {
  case "$(declare -p BASH_CMDS 2>/dev/null)" in
    declare\ -A*) printf 'yes' ;;
    *) printf 'no' ;;
  esac
}

td=$(pwd -P)
orig_path=$PATH
mkdir -p bin sub
printf '#!/usr/bin/env bash\nprintf "RAN_TOOL_ONE\\n"\n' > bin/tool_one
printf '#!/usr/bin/env bash\nprintf "RAN_TOOL_TWO\\n"\n' > bin/tool_two
chmod +x bin/tool_one bin/tool_two
export PATH="$td/bin:$orig_path"
hash -r

s1=0; d1=''
if [[ "$(is_assoc)" == yes ]] && [[ "${#BASH_CMDS[@]}" == 0 ]] && [[ "$(cnt_arr)" == 0 ]]; then
  tool_one > r1.out 2> r1.err
  rc=$?
  ht1=$(hash -t tool_one 2>/dev/null)
  if [[ $rc == 0 && "$(< r1.out)" == RAN_TOOL_ONE && ! -s r1.err ]] \
     && [[ -v 'BASH_CMDS[tool_one]' && "${BASH_CMDS[tool_one]}" == "$td/bin/tool_one" && "$ht1" == "${BASH_CMDS[tool_one]}" ]] \
     && [[ "${#BASH_CMDS[@]}" == 1 && "$(cnt_arr)" == 1 ]]; then
    s1=1
  fi
fi
d1="cnt=${#BASH_CMDS[@]} val=${BASH_CMDS[tool_one]-unset} path_td=$td"

s2=0; d2=''
hash -r
tool_one > /dev/null 2> r2.err
hl=$(hash -l 2>/dev/null)
hl_n=${hl//"$td"/TMPROOT}
if [[ "$hl_n" == 'builtin hash -p TMPROOT/bin/tool_one tool_one' && ! -s r2.err ]]; then
  hash -r
  hl_empty=$(hash -l 2>/dev/null)
  if [[ -z "$hl_empty" ]] && [[ "${#BASH_CMDS[@]}" == 0 ]]; then s2=1; fi
fi
d2="hl=$hl_n"

s3=0; d3=''
hash -r
o_cs=$(tool_two 2> cs.err)
cs_present=$([[ -v 'BASH_CMDS[tool_two]' ]] && echo yes || echo no)
( tool_two > p.out 2> p.err )
p_rc=$?
p_present=$([[ -v 'BASH_CMDS[tool_two]' ]] && echo yes || echo no)
tool_two > d.out 2> d.err
d_rc=$?
if [[ "$o_cs" == RAN_TOOL_TWO && ! -s cs.err && "$cs_present" == no ]] \
   && [[ $p_rc == 0 && "$(< p.out)" == RAN_TOOL_TWO && ! -s p.err && "$p_present" == no ]] \
   && [[ $d_rc == 0 && -v 'BASH_CMDS[tool_two]' && "${#BASH_CMDS[@]}" == 1 ]]; then
  s3=1
fi
d3="cs=$o_cs:$cs_present p=$(< p.out):$p_present d=$d_rc"

s4=0; d4=''
hash -r
BASH_CMDS[alias_cmd]="$td/bin/tool_two"
ht_a1_rc=0; ht_a1=$(hash -t alias_cmd 2>/dev/null) || ht_a1_rc=$?
IFS=: read -r -a pdirs <<< "$PATH"
on_disk_in_path=0
for pd in "${pdirs[@]}"; do
  if [[ -n "$pd" && -e "$pd/alias_cmd" ]]; then on_disk_in_path=$((on_disk_in_path + 1)); fi
done
alias_cmd > ra.out 2> ea.err
exec_rc1=$?
BASH_CMDS[alias_cmd]="$td/bin/tool_one"
ht_a2=$(hash -t alias_cmd 2>/dev/null)
alias_cmd > rb.out 2> eb.err
exec_rc2=$?
if [[ $ht_a1_rc == 0 && "$ht_a1" == "$td/bin/tool_two" && $on_disk_in_path == 0 ]] \
   && [[ $exec_rc1 == 0 && "$(< ra.out)" == RAN_TOOL_TWO && ! -s ea.err ]] \
   && [[ "$ht_a2" == "$td/bin/tool_one" && $exec_rc2 == 0 && "$(< rb.out)" == RAN_TOOL_ONE && ! -s eb.err ]]; then
  s4=1
fi
d4="hta1=$ht_a1 inpath=$on_disk_in_path r1=$(< ra.out) hta2=$ht_a2 r2=$(< rb.out)"

s5=0; d5=''
hash -r
hash -p "$td/bin/tool_one" via_hash_p
hp_val=${BASH_CMDS[via_hash_p]-}
hash -d via_hash_p 2> hdd.err
hd_rc=$?
gone=$([[ ! -v 'BASH_CMDS[via_hash_p]' ]] && echo yes || echo no)
hash -t via_hash_p > /dev/null 2>&1
ht_gone_rc=$?
hash -d missing_zz_key > hdm.out 2> hdm.err
hd_miss_rc=$?
if [[ "$hp_val" == "$td/bin/tool_one" && $hd_rc == 0 && "$gone" == yes && $ht_gone_rc == 1 ]] \
   && [[ $hd_miss_rc == 1 && -s hdm.err && "$(< hdm.err)" == *'not found'* && ! -s hdd.err ]]; then
  s5=1
fi
d5="hp=$hp_val hd=$hd_rc gone=$gone htrc=$ht_gone_rc miss=$hd_miss_rc"

s6=0; d6=''
hash -r
BASH_CMDS[alias_cmd]="$td/bin/tool_two"
unset 'BASH_CMDS[alias_cmd]'
uq_rc=$?
still_q=$([[ -v 'BASH_CMDS[alias_cmd]' ]] && echo yes || echo no)
val_q=${BASH_CMDS[alias_cmd]-}
hash -t alias_cmd > /dev/null 2>&1
ht_q=$?
alias_cmd > ra2.out 2> ea2.err
exec_q_rc=$?
set -f
unset BASH_CMDS[alias_cmd]
uq_u_rc=$?
set +f
still_u=$([[ -v 'BASH_CMDS[alias_cmd]' ]] && echo yes || echo no)
val_u=${BASH_CMDS[alias_cmd]-}
if [[ $uq_rc == 0 && "$still_q" == yes && "$val_q" == "$td/bin/tool_two" && $ht_q == 0 ]] \
   && [[ $exec_q_rc == 0 && "$(< ra2.out)" == RAN_TOOL_TWO ]] \
   && [[ $uq_u_rc == 0 && "$still_u" == yes && "$val_u" == "$td/bin/tool_two" ]]; then
  hash -d alias_cmd 2> /dev/null
  gone_d=$([[ ! -v 'BASH_CMDS[alias_cmd]' ]] && echo yes || echo no)
  hash -t alias_cmd > /dev/null 2>&1
  ht_d=$?
  [[ "$gone_d" == yes && $ht_d == 1 ]] && s6=1
fi
d6="uq=$uq_rc/$still_q htq=$ht_q uu=$uq_u_rc/$still_u goneD=$gone_d htd=$ht_d"

s7=0; d7=''
hash -r
BASH_CMDS[k1]="$td/bin/tool_one"
BASH_CMDS[k2]="$td/bin/tool_two"
n_before=${#BASH_CMDS[@]}
hash -r
n_after=${#BASH_CMDS[@]}
hl_after=$(hash -l 2>/dev/null)
hash -t k1 > /dev/null 2>&1
ht_k1=$?
k1 > /dev/null 2> k1.err
exec_k1=$?
if [[ $n_before == 2 && $n_after == 0 && -z "$hl_after" && $ht_k1 == 1 && $exec_k1 == 127 ]]; then s7=1; fi
d7="nb=$n_before na=$n_after htk1=$ht_k1 ex=$exec_k1"

s8=0; d8=''
hash -r
v0_empty=$([[ -v BASH_CMDS ]] && echo yes || echo no)
BASH_CMDS['0']='/some/path_zero'
v0_with0=$([[ -v BASH_CMDS ]] && echo yes || echo no)
vk0_with0=$([[ -v 'BASH_CMDS[0]' ]] && echo yes || echo no)
hash -d '0' 2>/dev/null
v0_after=$([[ -v BASH_CMDS ]] && echo yes || echo no)
BASH_CMDS[other_k]='/some/other'
v0_other=$([[ -v BASH_CMDS ]] && echo yes || echo no)
assoc_still=$(is_assoc)
if [[ "$v0_empty" == no && "$v0_with0" == yes && "$vk0_with0" == yes && "$v0_after" == no ]] \
   && [[ "$v0_other" == no && "${#BASH_CMDS[@]}" == 1 && "$assoc_still" == yes ]]; then
  hash -r
  [[ "$(cnt_arr)" == 0 ]] && s8=1
fi
d8="v=$v0_empty/$v0_with0/$v0_after/$v0_other assoc=$assoc_still"

s9=0
pf1=$( (
  hash -r
  BASH_CMDS[kp]="$td/bin/tool_one"
  n1=${#BASH_CMDS[@]}
  hash -t kp >/dev/null 2>&1; r1=$?
  PATH="$PATH"
  n2=${#BASH_CMDS[@]}
  hash -t kp >/dev/null 2>&1; r2=$?
  printf '%s %s %s %s' "$n1" "$r1" "$n2" "$r2"
) 2>/dev/null )
pf2=$( (
  hash -r
  BASH_CMDS[kp]="$td/bin/tool_two"
  hash -t kp >/dev/null 2>&1
  export PATH="$td/bin:$PATH"
  hash -t kp >/dev/null 2>&1; r2=$?
  printf '%s %s' "${#BASH_CMDS[@]}" "$r2"
) 2>/dev/null )
d9="pf1=$pf1 pf2=$pf2"
if [[ "$pf1" == '1 0 0 1' && "$pf2" == '0 1' ]]; then s9=1; fi

s10=0; d10=''
hash -r
"$td/bin/tool_one" > abs.out 2> abs.err
abs_rc=$?
n_abs=${#BASH_CMDS[@]}
tool_one > bare.out 2> bare.err
bare_rc=$?
n_bare=${#BASH_CMDS[@]}
if [[ $abs_rc == 0 && "$(< abs.out)" == RAN_TOOL_ONE && ! -s abs.err && $n_abs == 0 ]] \
   && [[ $bare_rc == 0 && "$(< bare.out)" == RAN_TOOL_ONE && $n_bare == 1 && -v 'BASH_CMDS[tool_one]' ]]; then
  s10=1
fi
d10="abs=$abs_rc/$n_abs bare=$bare_rc/$n_bare"

vals=("$s1" "$s2" "$s3" "$s4" "$s5" "$s6" "$s7" "$s8" "$s9" "$s10")
keys=(
  assoc_decl_count_after_direct
  hash_l_replay_format
  subshell_exec_not_persisted
  array_assign_syncs_hash
  hash_p_and_hash_d_bidirectional
  elem_unset_noop_quoted_unquoted
  hash_r_clears_array_and_hash
  dash_v_key0_semantics
  path_assign_flushes_cache
  abs_path_exec_not_hashed
)
ds=("$d1" "$d2" "$d3" "$d4" "$d5" "$d6" "$d7" "$d8" "$d9" "$d10")
all_ok=1
for i in 0 1 2 3 4 5 6 7 8 9; do
  if [[ "${vals[$i]}" != 1 ]]; then
    all_ok=0
    printf 'FAIL %s: %s\n' "${keys[$i]}" "${ds[$i]}" >&2
  fi
done
if [[ $all_ok != 1 ]]; then exit 1; fi
for k in "${keys[@]}"; do printf '%s=true\n' "$k"; done
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
assoc_decl_count_after_direct=true
hash_l_replay_format=true
subshell_exec_not_persisted=true
array_assign_syncs_hash=true
hash_p_and_hash_d_bidirectional=true
elem_unset_noop_quoted_unquoted=true
hash_r_clears_array_and_hash=true
dash_v_key0_semantics=true
path_assign_flushes_cache=true
abs_path_exec_not_hashed=true
```

![Bash BASH_CMDS 特殊数组与命令哈希缓存同步陷阱 终端实测输出截图](/images/bash-bashcmds-hash-cache-special-assoc-output.png)

前两组 `assoc_decl_count_after_direct=true` 与 `hash_l_replay_format=true` 确认初始形态与入缓存条件。脚本先跑 `hash -r` 确保干净起点（这很关键：脚本开头若调用了 `mkdir`、`chmod` 等外部命令，它们已经被缓存在 `BASH_CMDS` 里了），此时 `declare -p BASH_CMDS` 以 `declare -A` 开头，元素计数 `${#BASH_CMDS[@]}` 与循环累加计数都是 0。在当前 shell 直接执行 `tool_one`（输出重定向到文件后读出为 `RAN_TOOL_ONE`、stderr 文件为空、返回码 0）后，`BASH_CMDS[tool_one]` 存在且值精确等于 `$td/bin/tool_one`、`hash -t tool_one` 返回同样路径、数组元素数变为 1。`hash_l_replay_format=true` 验证只含这一条缓存时 `hash -l` 输出把临时目录替换成 `TMPROOT` 后精确等于 `'builtin hash -p TMPROOT/bin/tool_one tool_one'`——它是可直接重放的内建命令行，不是单独一行路径；`hash -r` 后 `hash -l` 输出为空串且计数归零。

第 3、4 组对照「执行入缓存」与「手动赋值同步」。`subshell_exec_not_persisted=true` 先用 命令替换捕获（把 `tool_two` 结果读进变量并单独重定向错误流） 捕获到 `RAN_TOOL_TWO`，父进程 `BASH_CMDS[tool_two]` 却不存在；再跑括号子 shell `( tool_two > p.out 2> p.err )` 返回 0 且输出文件是 `RAN_TOOL_TWO`，父进程依然没有 `tool_two` 键；最后在当前 shell 直接执行 `tool_two` 后父进程才出现该键且计数为 1。`array_assign_syncs_hash=true` 则证明赋值立即进哈希表：`hash -r` 后执行 `BASH_CMDS[alias_cmd]="$td/bin/tool_two"`，`hash -t alias_cmd` 返回码 0 且输出该路径；我们用 按冒号拆分 `PATH` 环境变量 并逐个目录检查 `[[ -e "$pd/alias_cmd" ]]` 确认磁盘上 `PATH` 任何目录都没有这个文件（这里刻意不用 `type -P` 判断，因为本机实测给哈希表写入 `alias_probe_x` 后 `type -P alias_probe_x` 会命中哈希缓存并返回假目标路径且返回码 0），然而直接输入裸名 `alias_cmd` 依然执行出 `RAN_TOOL_TWO`！再把它改赋 `tool_one` 的路径，`hash -t` 和执行结果立刻同步变为 `RAN_TOOL_ONE`。

第 5、6 组集中暴露「删除操作严重不对称」这一核心坑。`hash_p_and_hash_d_bidirectional=true` 中 `hash -p "$td/bin/tool_one" via_hash_p` 后 `BASH_CMDS[via_hash_p]` 立即出现且值匹配；执行 `hash -d via_hash_p` 返回 0 后数组键消失、`hash -t` 返回 1；对不存在的键跑 `hash -d missing_zz_key` 返回码为 1、重定向到文件的 stderr 非空且包含 `'not found'` 子串。`elem_unset_noop_quoted_unquoted=true` 中先设 `BASH_CMDS[alias_cmd]`，然后执行加引号的 `unset 'BASH_CMDS[alias_cmd]'`，返回码居然是 0，但键还在、值没变、`hash -t alias_cmd` 仍是 0、执行 `alias_cmd` 仍输出 `RAN_TOOL_TWO`；随后用 `set -f` 关闭通配再执行不加引号的 `unset BASH_CMDS[alias_cmd]` 并恢复 `set +f`，返回码依然 0、键值原封不动！只有改用 `hash -d alias_cmd` 之后，数组键才真正消失且 `hash -t` 变为 1。

第 7、8 组验证整体清空与 `-v` 测试的下标陷阱。`hash_r_clears_array_and_hash=true` 放入 `k1`、`k2` 两个元素后 `hash -r` 同时把数组计数清 0、`hash -l` 清空、`hash -t k1` 变 1，由于 `k1` 不在 `PATH` 中，再执行 `k1` 返回 127——清理缓存请用 `hash -r` 一键双向清空。`dash_v_key0_semantics=true` 验证空表时 `[[ -v BASH_CMDS ]]` 为假；赋 `BASH_CMDS['0']='/some/path_zero'` 后不带下标的 `[[ -v BASH_CMDS ]]` 和 `[[ -v 'BASH_CMDS[0]' ]]` 一起变真；用 `hash -d '0'` 删掉键 `'0'` 后两者又一起变假；接着只赋非零键 `BASH_CMDS[other_k]`（数组明明有 1 个元素、`declare -p` 仍是 `declare -A`），不带下标的 `[[ -v BASH_CMDS ]]` **依然为假**！铁证表明数组不带下标的 `-v` 测的是键名为 `'0'` 的元素是否存在，而不是变量是否声明；判断类型用 `declare -p` 看 `-A` 前缀，判断键存在性写全 `'BASH_CMDS[键名]'`。

最后两组 `path_assign_flushes_cache=true` 与 `abs_path_exec_not_hashed=true` 是脚本文档里很少提但实测确定的规则。前者在两个独立子 shell 里测：先写入 `BASH_CMDS[kp]` 并确认计数 1、`hash -t` 为 0，随后仅执行 `PATH = "$PATH"`（值完全没变）或 `export PATH="$td/bin:$PATH"`，结果数组计数立刻变 0、`hash -t kp` 返回 1（两段输出分别为 `'1 0 0 1'` 和 `'0 1'`）。这直接解释了为什么参考探针在 `export PATH="$td/bin:$PATH"` 之后立刻数 `BASH_CMDS` 元素个数是 0：给 `PATH` 赋值会让 Bash 作废整张命令哈希表。后者在 `hash -r` 后用带斜杠的全路径 `"$td/bin/tool_one"` 执行，虽然返回 0 并输出 `RAN_TOOL_ONE`，但数组计数保持 **0**——含 `/` 的命令路径不经 `PATH` 搜索也不写入哈希缓存；紧接着执行裸名 `tool_one`（经 `PATH` 找到）才把 `tool_one` 写入缓存。

## 常见报错与排查对照

下面这张表汇总 `BASH_CMDS` 在脚本缓存预热、条目删除与异常路径执行时最常见的误判现象与正确处理命令，方便对照现象直接找到根因。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `unset` 单元素后缓存命令仍执行旧路径 | 对特殊数组单键 `unset` 是返回码 0 的无效操作，哈希条目未删除 | 改用 `hash -d` 键名删除单键，全清用 `hash -r` |
| 命令替换跑过工具后 `hash -t` 查不到 | `$(...)` 在子 shell 执行，缓存修改随子进程退出丢弃 | 要在当前 shell 直接执行一次重定向输出，或用 `hash -p` 显式写入 |
| `[[ -v BASH_CMDS ]]` 在空表或仅非零键时报假 | 不带下标的 `-v` 实际检测的是键名 `0` 是否存在 | 判断关联数组用 `declare -p` 看 `declare -A`，查键写全下标 |
| 刚写入 `BASH_CMDS` 的缓存立刻消失 | 随后给 `PATH` 变量赋值触发了哈希表自动清空 | 先确定并设置最终 `PATH`，再预热或写入 `BASH_CMDS` |
| `hash -t` 失败但数组里还能读到值 | `set +h` 关闭 `hashall` 后 `hash -t` 查询报告未命中 | 检查 `$-` 是否含 `h`，用 `set -h` 恢复后再查询 |
| `unset BASH_CMDS` 后数组行为怪异 | 整数组解绑使后续赋值重建为普通索引数组，下标按算术求值 | 绝不用 `unset BASH_CMDS` 清缓存，只用 `hash -r` |
| 缓存命令执行返回 127 或 126 | 缓存目标路径不存在（127）或指向目录（126）且坏条目未淘汰 | 检查 `BASH_CMDS` 里的目标值并用 `hash -d` 清掉失效键 |

## 路径失效码、hashall 开关与整组解绑退化链

进阶脚本把视角深入到运行时解析层：缓存路径在执行时如何按当前目录解析、失效目标为何滞留缓存、关闭 `hashall` 对执行和 `hash -t` 的不对称影响，以及整数组 `unset` 后变量与哈希表分道扬镳的完整过程。

全部用例同时在 Cygwin Bash 5.3.20 与 Git Bash 5.2.26 上连跑多轮验证 stdout 逐字节一致，所有子 shell 和子 bash 的报错与输出都重定向到临时文件或捕获变量，主脚本外层 stderr 为零字节。

```bash
#!/usr/bin/env bash

td=$(pwd -P)
orig_path=$PATH
mkdir -p bin sub
printf '#!/usr/bin/env bash\nprintf "RAN_TOOL_ONE\\n"\n' > bin/tool_one
printf '#!/usr/bin/env bash\nprintf "RAN_TOOL_TWO\\n"\n' > bin/tool_two
printf '#!/usr/bin/env bash\nprintf "RAN_MANUAL_KEEP_FROM_PATH\\n"\n' > bin/manual_keep
chmod +x bin/tool_one bin/tool_two bin/manual_keep
export PATH="$td/bin:$orig_path"
hash -r

s1=0; d1=''
hash -r
BASH_CMDS[rel_c]='bin/tool_one'
rel_c > rel_root.out 2> rel_root.err
rc_root=$?
( cd sub || exit 99; rel_c >/dev/null 2> ../rel_sub.err; exit $? )
rc_sub=$?
val_rel=${BASH_CMDS[rel_c]-}
if [[ $rc_root == 0 && "$(< rel_root.out)" == RAN_TOOL_ONE && ! -s rel_root.err ]] \
   && [[ $rc_sub == 127 && -s rel_sub.err && "$val_rel" == 'bin/tool_one' && -v 'BASH_CMDS[rel_c]' ]]; then
  s1=1
fi
d1="root=$rc_root/$(< rel_root.out) sub=$rc_sub val=$val_rel errsz=$(wc -c < rel_sub.err 2>/dev/null || printf '?')"
hash -r

s2=0; d2=''
hash -r
BASH_CMDS[ghost]="$td/bin/no_such_zz"
ghost > g.out 2> g.err
rc_g=$?
kept_g=$([[ -v 'BASH_CMDS[ghost]' ]] && echo yes || echo no)
hash -t ghost > /dev/null 2>&1
ht_g=$?
if [[ $rc_g == 127 && "$kept_g" == yes && $ht_g == 0 && -s g.err && "$(< g.err)" == *'No such file or directory'* && ! -s g.out ]]; then
  hash -d ghost 2>/dev/null
  hash -t ghost > /dev/null 2>&1
  ht_g2=$?
  if [[ $ht_g2 == 1 && ! -v 'BASH_CMDS[ghost]' ]]; then s2=1; fi
fi
d2="rc=$rc_g kept=$kept_g ht=$ht_g ht2=${ht_g2-}"

s3=0; d3=''
hash -r
BASH_CMDS[dir_t]="$td/bin"
dir_t > d_t.out 2> d_t.err
rc_dir=$?
kept_dir=$([[ -v 'BASH_CMDS[dir_t]' ]] && echo yes || echo no)
BASH_CMDS[empty_t]=''
v_empty_key=$([[ -v 'BASH_CMDS[empty_t]' ]] && echo yes || echo no)
v_empty_val=$([[ -z "${BASH_CMDS[empty_t]}" ]] && echo yes || echo no)
empty_t > e_t.out 2> e_t.err
rc_empty=$?
kept_empty=$([[ -v 'BASH_CMDS[empty_t]' ]] && echo yes || echo no)
if [[ $rc_dir == 126 && "$kept_dir" == yes && -s d_t.err && ! -s d_t.out ]] \
   && [[ "$v_empty_key" == yes && "$v_empty_val" == yes && $rc_empty == 127 && "$kept_empty" == yes && -s e_t.err && ! -s e_t.out ]]; then
  s3=1
fi
d3="dir=$rc_dir/$kept_dir empty=$v_empty_key/$v_empty_val/$rc_empty/$kept_empty"
hash -r

s4=0; d4=''
hash -r
BASH_CMDS[keep_pre]="$td/bin/tool_one"
n_pre=${#BASH_CMDS[@]}
( BASH_CMDS['']="$BASH" ) > ek.out 2> ek.err
rc_ek=$?
n_post=${#BASH_CMDS[@]}
if [[ $rc_ek == 1 && -s ek.err && ! -s ek.out && "$n_pre" == "$n_post" ]] \
   && [[ "$(< ek.err)" == *'bad array subscript'* ]]; then s4=1; fi
d4="rc=$rc_ek n=$n_pre/$n_post hasBad=$([[ "$(< ek.err)" == *'bad array subscript'* ]] && echo yes || echo no)"
hash -r

s5=0; d5=''
hash -r
BASH_CMDS[manual_keep]="$td/bin/tool_one"
h_before=$([[ $- == *h* ]] && echo yes || echo no)
set +h
h_off=$([[ $- == *h* ]] && echo yes || echo no)
manual_keep > mk_off.out 2> mk_off.err
rc_mk_off=$?
out_mk_off=$(< mk_off.out)
arr_mk_off=${BASH_CMDS[manual_keep]-}
hash -t manual_keep > /dev/null 2>&1
ht_mk_off=$?
tool_two > t2_off.out 2> t2_off.err
rc_t2_off=$?
t2_cached_off=$([[ -v 'BASH_CMDS[tool_two]' ]] && echo yes || echo no)
set -h
h_on=$([[ $- == *h* ]] && echo yes || echo no)
hash -t manual_keep > /dev/null 2>&1
ht_mk_on=$?
manual_keep > mk_on.out 2> mk_on.err
rc_mk_on=$?
out_mk_on=$(< mk_on.out)
tool_two > t2_on.out 2> t2_on.err
t2_cached_on=$([[ -v 'BASH_CMDS[tool_two]' ]] && echo yes || echo no)
if [[ "$h_before" == yes && "$h_off" == no && $rc_mk_off == 0 && "$out_mk_off" == RAN_MANUAL_KEEP_FROM_PATH ]] \
   && [[ "$arr_mk_off" == "$td/bin/tool_one" && $ht_mk_off == 1 && $rc_t2_off == 0 && "$t2_cached_off" == no ]] \
   && [[ "$h_on" == yes && $ht_mk_on == 0 && $rc_mk_on == 0 && "$out_mk_on" == RAN_TOOL_ONE && "$t2_cached_on" == yes ]] \
   && [[ ! -s mk_off.err && ! -s mk_on.err ]]; then
  s5=1
fi
d5="h=$h_before/$h_off/$h_on off=$out_mk_off arr=$arr_mk_off ht=$ht_mk_off t2=$t2_cached_off on=$out_mk_on ht2=$ht_mk_on"
hash -r

s6=0
sub6=$( (
  hash -r
  BASH_CMDS[kold]="$td/bin/tool_one"
  unset BASH_CMDS
  declare -p BASH_CMDS >/dev/null 2>&1; rc_dp=$?
  ko=$(kold 2>/dev/null); rc_ko=$?
  hash -t kold >/dev/null 2>&1; rc_ht=$?
  hash -p "$td/bin/tool_two" via_hp_late >/dev/null 2>&1; rc_hp=$?
  ht_hp=$(hash -t via_hp_late 2>/dev/null); rc_ht_hp=$?
  declare -p BASH_CMDS >/dev/null 2>&1; rc_dp2=$?
  vo=$(via_hp_late 2>/dev/null); rc_vo=$?
  printf 'dp=%s ko=%s/%s ht=%s hp=%s ht_hp=%s/%s dp2=%s vo=%s/%s' "$rc_dp" "$ko" "$rc_ko" "$rc_ht" "$rc_hp" "$ht_hp" "$rc_ht_hp" "$rc_dp2" "$vo" "$rc_vo"
) 2>/dev/null )
exp6='dp=1 ko=RAN_TOOL_ONE/0 ht=0 hp=0 ht_hp='"$td/bin/tool_two"'/0 dp2=1 vo=RAN_TOOL_TWO/0'
d6="$sub6"
if [[ "$sub6" == "$exp6" ]]; then s6=1; fi

s7=0
sub7=$( (
  hash -r
  BASH_CMDS[kold]="$td/bin/tool_one"
  unset BASH_CMDS
  BASH_CMDS[reborn]="$td/bin/tool_two"
  decl1=$(declare -p BASH_CMDS 2>/dev/null); decl1=${decl1//"$td"/TMPROOT}
  hash -t reborn >/dev/null 2>&1; rc_reb=$?
  hash -t kold >/dev/null 2>&1; rc_kold=$?
  keys1=${!BASH_CMDS[*]}; n1=${#BASH_CMDS[@]}
  BASH_CMDS[another_key]="$td/bin/tool_one"
  decl2=$(declare -p BASH_CMDS 2>/dev/null); decl2=${decl2//"$td"/TMPROOT}
  n2=${#BASH_CMDS[@]}
  printf 'd1=[%s] reb=%s kold=%s k=[%s] n1=%s d2=[%s] n2=%s' "$decl1" "$rc_reb" "$rc_kold" "$keys1" "$n1" "$decl2" "$n2"
) 2>/dev/null )
exp7='d1=[declare -a BASH_CMDS=([0]="TMPROOT/bin/tool_two")] reb=1 kold=0 k=[0] n1=1 d2=[declare -a BASH_CMDS=([0]="TMPROOT/bin/tool_one")] n2=1'
d7="$sub7"
if [[ "$sub7" == "$exp7" ]]; then s7=1; fi

s8=0; d8=''
hash -r
BASH_CMDS[only_parent]="$td/bin/tool_one"
printf '%s\n' \
  'n=${#BASH_CMDS[@]}' \
  'case "$(declare -p BASH_CMDS 2>/dev/null)" in declare\ -A*) a=yes ;; *) a=no ;; esac' \
  'hash -t only_parent >/dev/null 2>&1; rc=$?' \
  'printf "%s|%s|%s" "$n" "$a" "$rc"' > child_b.sh
"$BASH" ./child_b.sh > cb.out 2> cb.err
rc_cb=$?
parent_still=$([[ "${BASH_CMDS[only_parent]}" == "$td/bin/tool_one" ]] && echo yes || echo no)
sub8=$( (
  unset BASH_CMDS
  "$BASH" ./child_b.sh 2>/dev/null
) 2>/dev/null )
d8="cb=$(< cb.out) rc=$rc_cb parent=$parent_still sub8=$sub8"
if [[ $rc_cb == 0 && ! -s cb.err && "$(< cb.out)" == '0|yes|1' && "$parent_still" == yes && "$sub8" == '0|yes|1' ]]; then
  s8=1
fi

s9=0; d9=''
hash -r
BASH_CMDS[k_a]="$td/bin/tool_one"
BASH_CMDS[k_b]="$td/bin/tool_two"
BASH_CMDS[k_c]="$td/bin/tool_one"
unset 'BASH_CMDS[k_b]' 2>/dev/null
n_after_unset=${#BASH_CMDS[@]}
hash -d k_b 2>/dev/null
n_after_hd=${#BASH_CMDS[@]}
hash -p "$td/bin/tool_two" k_b
n_after_hp=${#BASH_CMDS[@]}
hash -d k_a k_c > /dev/null 2> hdmulti.err
rc_hd_multi=$?
keys_left=${!BASH_CMDS[*]}
if [[ $n_after_unset == 3 && $n_after_hd == 2 && $n_after_hp == 3 ]] \
   && [[ $rc_hd_multi == 0 && ! -s hdmulti.err && "$keys_left" == k_b ]]; then
  s9=1
fi
d9="n=$n_after_unset/$n_after_hd/$n_after_hp rcm=$rc_hd_multi left=[$keys_left]"
hash -r

s10=0; d10=''
hash -r
BASH_CMDS[parent_only]="$td/bin/tool_one"
sub10=$( (
  ht_p_in=$(hash -t parent_only 2>/dev/null); rc_ht_in=$?
  hash -d parent_only 2>/dev/null
  BASH_CMDS[sub_only]="$td/bin/tool_two"
  in_parent_gone=$([[ ! -v 'BASH_CMDS[parent_only]' ]] && echo yes || echo no)
  in_sub_has=$([[ -v 'BASH_CMDS[sub_only]' ]] && echo yes || echo no)
  printf 'htin=%s/%s in_gone=%s in_sub=%s' "$ht_p_in" "$rc_ht_in" "$in_parent_gone" "$in_sub_has"
) 2>/dev/null )
par_parent_kept=$([[ -v 'BASH_CMDS[parent_only]' ]] && echo yes || echo no)
par_sub_absent=$([[ ! -v 'BASH_CMDS[sub_only]' ]] && echo yes || echo no)
exp10='htin='"$td/bin/tool_one"'/0 in_gone=yes in_sub=yes'
d10="$sub10 | par=$par_parent_kept/$par_sub_absent"
if [[ "$sub10" == "$exp10" && "$par_parent_kept" == yes && "$par_sub_absent" == yes ]]; then s10=1; fi
hash -r

vals=("$s1" "$s2" "$s3" "$s4" "$s5" "$s6" "$s7" "$s8" "$s9" "$s10")
keys=(
  rel_path_resolves_at_exec_cwd
  ghost_127_key_retained
  dir_126_empty_val_127
  empty_key_rejected_rc1
  hashall_off_bypass_and_keep
  whole_unset_detaches_hash_lives
  reborn_indexed_arith_subscript
  child_bash_fresh_hash_table
  selective_hash_d_cleanup
  subshell_hash_copy_isolation
)
ds=("$d1" "$d2" "$d3" "$d4" "$d5" "$d6" "$d7" "$d8" "$d9" "$d10")
all_ok=1
for i in 0 1 2 3 4 5 6 7 8 9; do
  if [[ "${vals[$i]}" != 1 ]]; then
    all_ok=0
    printf 'FAIL %s: %s\n' "${keys[$i]}" "${ds[$i]}" >&2
  fi
done
if [[ $all_ok != 1 ]]; then exit 1; fi
for k in "${keys[@]}"; do printf '%s=true\n' "$k"; done
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
rel_path_resolves_at_exec_cwd=true
ghost_127_key_retained=true
dir_126_empty_val_127=true
empty_key_rejected_rc1=true
hashall_off_bypass_and_keep=true
whole_unset_detaches_hash_lives=true
reborn_indexed_arith_subscript=true
child_bash_fresh_hash_table=true
selective_hash_d_cleanup=true
subshell_hash_copy_isolation=true
```

前三组聚焦写入缓存的路径值在真正执行时的解析与错误码。`rel_path_resolves_at_exec_cwd=true` 把相对字符串 `'bin/tool_one'` 直接赋给 `BASH_CMDS[rel_c]`：在原临时目录直接执行 `rel_c` 返回 0 并输出 `RAN_TOOL_ONE`，而在 `( cd sub || exit 99; rel_c ... )` 子目录子 shell 里执行返回 **127** 且 stderr 文件非空，回到父环境后 `BASH_CMDS[rel_c]` 的值仍然是原封不动的 `'bin/tool_one'`。这证明 `BASH_CMDS` 存的是未经规范化的字符串，**相对路径是在执行那一刻按当时的 cwd 去解析的**，不会在你赋值时转成绝对路径，所以手动写缓存值务必给绝对路径。`ghost_127_key_retained=true` 给 `BASH_CMDS[ghost]` 指向一个不存在的文件路径 `no_such_zz`：执行返回 127、stderr 文件包含 `'No such file or directory'`，执行失败后键依然存在且 `hash -t ghost` 返回码仍为 **0**！缓存命中后目标缺失并不会像首次 PATH 搜索失败那样自动淘汰条目或回退重搜，坏条目会一直留着，直到 `hash -d ghost` 后键消失、`hash -t` 才变 1。`dir_126_empty_val_127=true` 继续测两类特殊值：把值设为目录路径 `$td/bin` 执行返回 **126**且 stderr 非空、键保留；把值设为空字符串 `BASH_CMDS[empty_t]=''` 可以合法存入（`-v` 为真、值长度为零），执行返回 **127** 且 stderr 非空、键同样保留。126 与 127 的经典退出码分界在缓存命中时同样严格成立。

`empty_key_rejected_rc1=true` 补上键名这一侧的限制：在子 shell 中执行 `BASH_CMDS['']="$BASH"` 返回码为 **1**、stdout 文件为空、stderr 文件非空且内容匹配 `bad array subscript`（关联数组拒绝空下标），同时父进程原有的数组元素数量前后完全没变。第 5 组 `hashall_off_bypass_and_keep=true` 用两个输出不同的脚本精确分辨执行路径：我们把 `BASH_CMDS[manual_keep]` 指向 `tool_one`（运行时打印 `RAN_TOOL_ONE`），而 `PATH` 里也存在一个真名叫 `manual_keep` 的脚本（打印 `RAN_MANUAL_KEEP_FROM_PATH`）。默认 `$-` 含 `h` 时先 `hash -r` 只保留这一条手动映射；执行 `set +h` 关闭 `hashall` 后：在当前 shell 直接执行 `manual_keep` 输出变成 **`RAN_MANUAL_KEEP_FROM_PATH`**——执行阶段**绕过了缓存**去搜了 `PATH`；但 `BASH_CMDS[manual_keep]` 里的旧数组值仍是 `$td/bin/tool_one`（旧条目保留没被覆盖）；更反直觉的是此时跑内建 `hash -t manual_keep` 返回码为 **1**——尽管数组里能读到旧值，`hash -t` 在 `set +h` 下也报未命中！在 `set +h` 期间直接执行 `tool_two` 虽然运行成功，但 `BASH_CMDS[tool_two]` 并未新增（不查也不写新缓存）。再执行 `set -h` 恢复后：`hash -t manual_keep` 立刻回到返回码 0，直接执行 `manual_keep` 重新输出 `RAN_TOOL_ONE`（缓存数据关闭期间只是休眠并未丢失），而刚才未缓存的 `tool_two` 在 `-h` 下直接执行后才真正进入数组。

第 6、7 组连起来演示整数组解绑后的“双轨世界”，全部在隔离子 shell 内完成以免破坏主脚本变量表。`whole_unset_detaches_hash_lives=true` 先设 `BASH_CMDS[kold]` 指向 `tool_one`，然后执行不带下标的 `unset BASH_CMDS`：随后 `declare -p BASH_CMDS` 返回码变成 **1**（变量绑定已从变量表里拆掉，`declare -p` 报错被重定向丢弃）；但接着执行裸名 `kold` 依然输出 `RAN_TOOL_ONE` 且返回码 0，`hash -t kold` 依然返回 **0**——内部哈希表与 `BASH_CMDS` 变量绑定是两份东西，壳拆了表还在！更有趣的是，在变量尚未重新创建的状态下调用内建 `hash -p "$td/bin/tool_two" via_hp_late` 依然返回 0、`hash -t via_hp_late` 能查到 `$td/bin/tool_two`、执行 `via_hp_late` 输出 `RAN_TOOL_TWO`，而 `declare -p BASH_CMDS` **仍然返回 1**——`hash -p` 只改内部哈希表，不会顺手把特殊变量 `BASH_CMDS` 重新绑定出来。

`reborn_indexed_arith_subscript=true` 继续在同一子 shell 里往已经消失的 `BASH_CMDS` 重新赋值 `BASH_CMDS[reborn]="$td/bin/tool_two"`：此时 Bash 创建出来的只是一个**同名的普通索引数组**，不再是特殊关联数组！规范化临时路径后 `declare -p BASH_CMDS` 的精确输出是 `declare -a BASH_CMDS=([0]="TMPROOT/bin/tool_two")`——普通索引数组的下标按**算术表达式**求值，未定义的标识符 `reborn` 算术值为 `0`，所以字符串下标写成了整数下标 `0`！此时键列表 `${!BASH_CMDS[*]}` 只有 `'0'`、数组长度 1，`hash -t reborn` 返回码为 1（新赋值根本没进哈希表），而旧条目 `hash -t kold` 依然为 0。紧接着再写 `BASH_CMDS[another_key]="$td/bin/tool_one"`，`another_key` 算术值同样是 0，于是**直接覆盖同一个下标 `[0]`**，`declare -p` 变为 `declare -a BASH_CMDS=([0]="TMPROOT/bin/tool_one")` 且数组长度仍为 1！可见内置映射身份只在 shell 初始化注册，普通 `unset` 销毁绑定后只能靠重启 bash 子进程恢复。

最后三组补齐进程边界、批量清理与子 shell 读写模型。`child_bash_fresh_hash_table=true` 在父 shell 设好 `BASH_CMDS[only_parent]` 后，用 `"$BASH" ./child_b.sh` 启动新 bash 子进程执行脚本文件：子进程内元素个数为 **0**、`declare -p` 恢复为标准 `declare -A`、`hash -t only_parent` 返回码为 **1**（子脚本输出 `'0|yes|1'`），子进程 stderr 为空且父进程的 `only_parent` 不受影响。我们还在一个先执行了 `unset BASH_CMDS` 的子 shell 里再启动新 bash 子进程，新子进程依然输出 `'0|yes|1'`——新 bash 进程总是从内部干净状态重新初始化特殊数组，哈希表存在各 bash 进程私有内存中，既不随环境变量导出也不随新 `exec` 继承。`selective_hash_d_cleanup=true` 演示正确的日常清理姿势：设 `k_a`、`k_b`、`k_c` 三键后 `unset 'BASH_CMDS[k_b]'` 计数仍为 3；`hash -d k_b` 计数降到 2；`hash -p` 重新加回 `k_b` 计数回 3；最后 `hash -d k_a k_c`（`hash -d` 接受多个键名参数）一次返回 0 且 stderr 为空，精确删掉 `k_a` 和 `k_c`，剩下的键列表只有 `k_b`。`subshell_hash_copy_isolation=true` 则把子 shell 继承模型讲完整：父进程先设 `parent_only`，子 shell 内 `hash -t parent_only` **能查到**相同路径（返回码 0）——子 shell 继承的是父哈希表的一份内存副本供读取；子 shell 随后 `hash -d parent_only` 并新增 `sub_only` 后，子 shell 内自己看到 `parent_only` 已删、`sub_only` 已加；回到父 shell 后，`parent_only` 依旧保留、`sub_only` 依旧不存在。一句话概括就是“启动单向继承副本、运行各自独立修改、退出绝不回写父进程”，本页所有的 `$(...)` 不持久、子 shell 隔离、新 bash 零继承现象都能由这一条模型统一解释。

## 注意事项与适用边界

- 清理 `BASH_CMDS` 单个缓存项必须写 `hash -d` 键名，清空全部用 `hash -r`；`unset` 单元素返回 0 却不删除任何内容，极易让清理逻辑空转。
- 绝不要用整数组 `unset BASH_CMDS` 清缓存：内部旧哈希仍会被执行，且随后重新赋值的同名变量会退化成普通索引数组，把字符串下标按算术值求成 0。
- 先设置好最终 `PATH` 再预热或写入命令缓存，因为给 `PATH` 赋值会清空整张哈希表；指望预热后通过 `$(cmd --version)` 预热父进程缓存也不会生效。
- 手动给 `BASH_CMDS` 赋值时写绝对路径并保证目标存在：相对路径按执行时目录解析，指向不存在文件的坏缓存返回 127 后仍滞留在表里不会自动淘汰。

