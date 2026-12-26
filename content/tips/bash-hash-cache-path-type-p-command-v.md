---
title: Bash hash 缓存陈旧失效与 type、command -v 查找差异
slug: bash-hash-cache-path-type-p-command-v
summary: Bash hash 缓存不因删文件自动失效；hash -r 清全表、hash -d 删单项、改 PATH 亦清表。
category: terminal-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-09-18'
publishedAt: '2026-09-18'
tags:
- bash
- shell
- hash-cache
- git-bash
---

本文讲的 hash 不是加密散列，而是 Bash 内建命令路径哈希缓存——一张把外部命令名字映射到绝对可执行路径的内存查找表，我们在 Bash 5.3.20 上实测并在 Git Bash 5.2.26 上逐项交叉复核一致。

很多 Linux 与 Git Bash 用户都遇到过：刚把工具升级或换到 PATH 的新目录，新开终端敲命令正常，偏偏开了一下午的终端或 CI 长驻 shell 报 No such file or directory。根源就是 Bash 的 hash 缓存（由 hashall 选项控制，set -h 开、set +h 关）。Bash 把解析过的外部命令名与绝对路径记进内存表，下次执行**优先拿缓存路径去 exec，不再遍历 PATH**；而 Bash 只监听 PATH 变量赋值，不监控磁盘文件。删掉 A 目录的 dtprobe 后，即便 B 目录里还有可执行同名脚本且 PATH 不变，Bash 依然按缓存死磕 A 旧路径报退出码 **127**，且失败后这条陈旧记录**仍留在表里**（不自动剔除），直到 hash -r 或针对它的 hash -d 才重新找到 B。

围绕这张内存表还有几条机制决定的边界：hash 表只存外部命令路径，不存内建、函数、别名或关键字；用带斜杠的路径（如绝对路径或 ./tool）调用脚本绕过 PATH 查找，**不会写入 hash 表**。hash -p 可把名字钉死到指定路径覆盖 PATH 顺序甚至脱离 PATH 命中，但它不检查目标文件是否存在，钉错路径也返回 0。给 PATH 变量赋值（哪怕原样自赋值）会自动清空整张表；原地覆盖文件内容但保留路径不变则立即生效，因为缓存记的是路径字符串而非内容。命令替换和括号子 shell 在 fork 子进程里改缓存，退出时修改销毁不回传父 shell。

另一半主题是脚本里如何查命令类型与真实路径：type -t 输出 keyword、builtin、function、alias、file 五种单词；type -a 会把函数源码多行打印导致不能按行数数来源，type -at 则每来源一行类型单词；type -P（大写）跳过函数与别名只找外部文件路径，小写 type -p 对非文件却返回 rc 0 且无输出；command -v 对函数给函数名、对别名给完整 alias 定义串、对外部文件才给路径。

## 操作与核心参数

下面代码在 Bash 5.2.26（Git Bash）下直接运行并兼容 5.3：准备两个目录的同名脚本后演示当前 shell 直接重定向执行入缓存、删旧文件后的陈旧缓存 127、hash -r 恢复执行、hash -p 钉死路径覆盖 PATH 顺序，以及 type -t、command -v 与 type -P 对同名包装函数的不同回答。所有报错输出重定向到临时文件并在退出时清理。

```bash
tmp=$(mktemp -d)
trap 'rm -rf "$tmp" >/dev/null 2>&1 || :' EXIT
mkdir -p "$tmp/A" "$tmp/B"
printf '#!/usr/bin/env bash\necho FROM_A\n' > "$tmp/A/dtprobe"
printf '#!/usr/bin/env bash\necho FROM_B\n' > "$tmp/B/dtprobe"
printf '#!/usr/bin/env bash\necho PIN_A\n' > "$tmp/A/pinme"
printf '#!/usr/bin/env bash\necho PIN_B\n' > "$tmp/B/pinme"
chmod +x "$tmp/A/dtprobe" "$tmp/B/dtprobe" "$tmp/A/pinme" "$tmp/B/pinme"

PATH="$tmp/A:$tmp/B:/usr/bin:/bin"
set -h
hash -r
dtprobe > "$tmp/out1.txt"
IFS= read -r r1 < "$tmp/out1.txt"
mapfile -t h1 < <(hash -l 2>/dev/null)
printf 'first_run=%s hash_entries=%s\n' "$r1" "${#h1[@]}"

rm -f "$tmp/A/dtprobe"
dtprobe > "$tmp/out2.txt" 2> "$tmp/err2.txt"
rc_stale=$?
IFS= read -r err_line < "$tmp/err2.txt"
if [[ ! -s "$tmp/out2.txt" ]]; then out_empty=yes; else out_empty=no; fi
if [[ "$err_line" == *"No such file"* ]]; then has_nosuch=yes; else has_nosuch=no; fi
printf 'stale_rc=%s stdout_empty=%s err_has_nosuch=%s\n' "$rc_stale" "$out_empty" "$has_nosuch"

hash -r
dtprobe > "$tmp/out3.txt"
IFS= read -r r3 < "$tmp/out3.txt"
printf 'after_hash_r=%s\n' "$r3"

hash -r
hash -p "$tmp/B/pinme" pinme
pinme > "$tmp/pin.txt"
IFS= read -r pin_r < "$tmp/pin.txt"
printf 'hash_p_pin_overrides_path=%s\n' "$pin_r"

wrapme() { echo FN_WRAP; }
tp_wrap=$(type -P pinme)
printf 'type_t_fn=%s command_v_fn=%s type_P_pinme_rel=%s\n' "$(type -t wrapme)" "$(command -v wrapme)" "${tp_wrap#"$tmp"}"
```

| 实测行为与边界 | 作用与默认值 | 实测行为与边界 |
|---|---|---|
| `hash` 与 `hash -l` 列表输出 | 显示缓存表；不带选项列 hits 与 command 两列，-l 输出可重放命令 | hash -l 每行形如 builtin hash -p 路径 名字，含空格路径自动加单引号 |
| `hash -r` 清空整个哈希表缓存项 | 清空当前 shell 的全部命令路径缓存项 | 在 hashall 开启时返回 0；set +h 关闭 hashall 时调用返回 1 |
| `hash -d name` 删除单项缓存 | 精确删除指定命令名的缓存项，不影响其他已缓存命令 | 删除成功返回 0；目标名字本就不在表中时返回退出码 1 |
| `hash -p path name` 钉死路径 | 手动把 name 的缓存路径设为 path，跳过 PATH 顺序搜索 | 不校验 path 是否存在也返回 0；覆盖原项并把 hits 计数重置为 0 |
| `set -h`、`set +h` 与 `hashall` 选项 | 开启或关闭外部命令路径自动哈希（$- 中含 h 表示开启） | set +h 后执行外部命令不入表，此时 hash -l 报 hashing disabled 需重定向 stderr |
| `type -t`、`-a`、`-at` 类型查询 | -t 输出类别单词；-a 列全部同名来源；-at 每来源一行类型单词 | 五种单词为 keyword、builtin、function、alias、file；type -a 对函数打印多行源码 |
| `type -P`、`type -p` 与 `command -v` | 查找外部路径或命令解析结果的内建诊断工具 | type -P 非文件返回 1；type -p 对存在的非文件返回 0 但无输出；command -v 对函数给名字 |

## CI 自托管 Runner 工具升级后的路径错乱排查

设想你维护自托管 CI Runner 和长期开着的远程开发终端：运维刚把内部工具迁移到新目录或替换了旧二进制，结果开发者当前终端敲命令报 No such file or directory（rc 127），或者明明 PATH 里新目录在前却仍跑旧目录的文件；而新开 SSH 窗口一切正常。还有人写脚本测试缓存时用 r=$(工具名) 触发，看到当前 shell 的 hash 表里没记录，误以为 Bash 根本不缓存这个工具。

按本文机制可以统一解释：旧终端内存里留着旧路径映射，旧文件被删移后 Bash 按缓存路径 exec 拿到系统 ENOENT 报 127，既不自动遍历 PATH 也不清除死缓存；新开终端哈希表为空所以正常。现场恢复直接敲内建 hash -r，或只想刷新单个升级工具用 hash -d 名字（保留其他缓存项），重新赋值一次 PATH 也会清表；临时想绕过缓存跑一次指定二进制，可直接用带斜杠的绝对路径调用。测试当前 shell 缓存必须在当前 shell 直接执行并重定向到文件读结果，不能用 $() 触发——子 shell 的缓存写入随进程退出就丢了。

写 CI 脚本时把本文防自污染纪律固化下来：统计缓存项数用纯内建 mapfile 读 hash -l 再取数组长度，**绝不用管道接外部 wc 数行数**——wc 自身也是外部程序，执行它就会被缓存进表让数字多出 1（同理测试段里别夹 chmod、sed 等外部命令，准备与授权全部在 hash -r 之前做完）。日常脚本查工具是否存在用 command -v 名字重定向到空；区分函数/别名/内建用 type -t；要绕开同名函数包装拿真实可执行文件绝对路径，用大写 type -P。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
#!/usr/bin/env bash
orig_path="$PATH"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp" >/dev/null 2>&1 || :' EXIT
mkdir -p "$tmp/A" "$tmp/B" "$tmp/PA" "$tmp/PB" "$tmp/EXT"

printf '#!/usr/bin/env bash\necho FROM_A\n' > "$tmp/A/dtprobe"
printf '#!/usr/bin/env bash\necho FROM_B\n' > "$tmp/B/dtprobe"
printf '#!/usr/bin/env bash\necho FROM_PA\n' > "$tmp/PA/pprobe"
printf '#!/usr/bin/env bash\necho FROM_PB\n' > "$tmp/PB/pprobe"
printf '#!/usr/bin/env bash\necho ONE\n' > "$tmp/EXT/cmd_one"
printf '#!/usr/bin/env bash\necho TWO\n' > "$tmp/EXT/cmd_two"
printf '#!/usr/bin/env bash\necho DIRECT\n' > "$tmp/EXT/c_direct"
printf '#!/usr/bin/env bash\necho SUBST\n' > "$tmp/EXT/c_subst"
printf '#!/usr/bin/env bash\necho NH\n' > "$tmp/EXT/c_nh"
printf '#!/usr/bin/env bash\necho MYFN_EXT\n' > "$tmp/EXT/myfn"
chmod +x "$tmp/A/dtprobe" "$tmp/B/dtprobe" "$tmp/PA/pprobe" "$tmp/PB/pprobe" "$tmp/EXT/"*

# k1: hash -l format and cached A path after direct current-shell execution
PATH="$tmp/A:$tmp/B:$tmp/EXT:/usr/bin:/bin"
set -h
hash -r
dtprobe > "$tmp/b1.txt"
rc1=$?
IFS= read -r r1 < "$tmp/b1.txt"
mapfile -t hl1 < <(hash -l 2>/dev/null)
mapfile -t hraw1 < <(hash 2>/dev/null)
k1_ok=0
if [[ "$rc1" == "0" && "$r1" == "FROM_A" && "${#hl1[@]}" -eq 1 ]]; then
  if [[ "${hl1[0]}" == *"hash -p "* && "${hl1[0]}" == *"$tmp/A/dtprobe dtprobe" ]]; then
    if [[ "${#hraw1[@]}" -eq 2 && "${hraw1[0]}" == $'hits\tcommand' && "${hraw1[1]}" =~ ^[[:space:]]*1[[:space:]] && "${hraw1[1]}" == *"$tmp/A/dtprobe"* ]]; then
      k1_ok=1
    fi
  fi
fi

# k2: stale cached path yields 127 and stays cached until hash -r
rm -f "$tmp/A/dtprobe"
dtprobe > "$tmp/b2o.txt" 2> "$tmp/b2e.txt"
rc2=$?
IFS= read -r e2 < "$tmp/b2e.txt"
mapfile -t hst < <(hash -l 2>/dev/null)
stale_a_present=0
for l in "${hst[@]}"; do
  [[ "$l" == *"$tmp/A/dtprobe dtprobe" ]] && stale_a_present=1
done
hash -r
dtprobe > "$tmp/b2o3.txt" 2> "$tmp/b2e3.txt"
rc3=$?
IFS= read -r r3 < "$tmp/b2o3.txt"
mapfile -t hafter < <(hash -l 2>/dev/null)
b_in_hash=0
for l in "${hafter[@]}"; do
  [[ "$l" == *"$tmp/B/dtprobe dtprobe" ]] && b_in_hash=1
done
k2_ok=0
if [[ "$rc2" == "127" && ! -s "$tmp/b2o.txt" && "$e2" == *"No such file"* && "$stale_a_present" == "1" ]]; then
  if [[ "$rc3" == "0" && "$r3" == "FROM_B" && "$b_in_hash" == "1" ]]; then
    k2_ok=1
  fi
fi

# k3: hash -p pins B path even though A/PA directory is first in PATH
PATH="$tmp/PA:$tmp/PB:/usr/bin:/bin"
hash -r
hash -p "$tmp/PB/pprobe" pprobe
pprobe > "$tmp/b3.txt"
IFS= read -r pr < "$tmp/b3.txt"
mapfile -t hp < <(hash -l 2>/dev/null)
k3_ok=0
if [[ "$pr" == "FROM_PB" && "${#hp[@]}" -eq 1 && "${hp[0]}" == *"$tmp/PB/pprobe pprobe" ]]; then
  k3_ok=1
fi

# k4: PATH append and even PATH self-assignment clear the hash table (pure builtins only)
mapfile -t c_before < <(hash -l 2>/dev/null)
PATH="$PATH:/nonexistent_probe_dir_918"
mapfile -t c_after_append < <(hash -l 2>/dev/null)
hash -p "$tmp/PB/pprobe" pprobe
mapfile -t c_before_self < <(hash -l 2>/dev/null)
PATH="$PATH"
mapfile -t c_after_self < <(hash -l 2>/dev/null)
k4_ok=0
if [[ "${#c_before[@]}" -eq 1 && "${#c_after_append[@]}" -eq 0 && "${#c_before_self[@]}" -eq 1 && "${#c_after_self[@]}" -eq 0 ]]; then
  k4_ok=1
fi

# k5: hash -d removes only the named entry (pure builtins plus two target scripts)
PATH="$tmp/EXT:/usr/bin:/bin"
hash -r
mapfile -t h0 < <(hash -l 2>/dev/null)
cmd_one > /dev/null
cmd_two > /dev/null
mapfile -t h2 < <(hash -l 2>/dev/null)
hash -d cmd_one
rc_hd=$?
mapfile -t h1 < <(hash -l 2>/dev/null)
one_present=0
two_present=0
for l in "${h1[@]}"; do
  [[ "$l" == *" cmd_one" ]] && one_present=1
  [[ "$l" == *" cmd_two" ]] && two_present=1
done
hash -d zzz_not_cached_918 2>/dev/null
rc_hd_miss=$?
k5_ok=0
if [[ "${#h0[@]}" -eq 0 && "${#h2[@]}" -eq 2 && "${#h1[@]}" -eq 1 && "$rc_hd" == "0" ]]; then
  if [[ "$one_present" == "0" && "$two_present" == "1" && "$rc_hd_miss" == "1" ]]; then
    k5_ok=1
  fi
fi

# k6: direct current-shell call caches, command substitution does not write back to parent
hash -r
c_direct > /dev/null
mapfile -t hd < <(hash -l 2>/dev/null)
hash -r
sub_out=$(c_subst)
mapfile -t hs < <(hash -l 2>/dev/null)
k6_ok=0
if [[ "${#hd[@]}" -eq 1 && "${hd[0]}" == *" c_direct" && "${#hs[@]}" -eq 0 && "$sub_out" == "SUBST" ]]; then
  k6_ok=1
fi

# k7: hashall option set +h disables caching and hash -l/-r/-p stay quiet with 2>/dev/null
hash -r
set +h
flag_h_off=0
[[ $- != *h* ]] && flag_h_off=1
c_nh > /dev/null
mapfile -t hn < <(hash -l 2>/dev/null)
hash -r 2>/dev/null
rc_hr_off=$?
hash -p "$tmp/EXT/c_nh" c_nh 2>/dev/null
rc_hp_off=$?
set -h
flag_h_on=0
[[ $- == *h* ]] && flag_h_on=1
c_nh > /dev/null
mapfile -t hy < <(hash -l 2>/dev/null)
k7_ok=0
if [[ "$flag_h_off" == "1" && "${#hn[@]}" -eq 0 && "$rc_hr_off" == "1" && "$rc_hp_off" == "1" ]]; then
  if [[ "$flag_h_on" == "1" && "${#hy[@]}" -eq 1 && "${hy[0]}" == *" c_nh" ]]; then
    k7_ok=1
  fi
fi

# k8: type -t five category words plus builtin lookup and missing rc
PATH="$tmp/EXT:/usr/bin:/bin"
myfn() { echo FN_BODY; echo FN_LINE2; }
shopt -s expand_aliases
alias myal='echo AL'
t_kw=$(type -t if)
t_bi=$(type -t cd)
t_fn=$(type -t myfn)
t_al=$(type -t myal)
t_file=$(type -t cmd_one)
t_type=$(type -t type)
t_cmd=$(type -t command)
t_miss=$(type -t zzz_missing_918 2>/dev/null)
rc_tmiss=$?
k8_ok=0
if [[ "$t_kw" == "keyword" && "$t_bi" == "builtin" && "$t_fn" == "function" && "$t_al" == "alias" && "$t_file" == "file" ]]; then
  if [[ "$t_type" == "builtin" && "$t_cmd" == "builtin" && "$rc_tmiss" != "0" && -z "$t_miss" ]]; then
    k8_ok=1
  fi
fi

# k9: type -at vs type -a, type -P vs -p, command -v outputs
mapfile -t ta < <(type -at myfn 2>/dev/null)
mapfile -t taa < <(type -a myfn 2>/dev/null)
tp_myfn=$(type -P myfn 2>/dev/null); rc_tp_myfn=$?
tlow_myfn=$(type -p myfn 2>/dev/null); rc_tlow_myfn=$?
tp_cd=$(type -P cd 2>/dev/null); rc_tp_cd=$?
tp_miss=$(type -P zzz_missing_918 2>/dev/null); rc_tp_miss=$?
cv_fn=$(command -v myfn)
cv_al=$(command -v myal)
cv_ext=$(command -v cmd_one)
tp_ext=$(type -P cmd_one)
k9_ok=0
if [[ "${#ta[@]}" -eq 2 && "${ta[0]}" == "function" && "${ta[1]}" == "file" && "${#taa[@]}" -gt 2 ]]; then
  if [[ "$tp_myfn" == "$tmp/EXT/myfn" && "$rc_tp_myfn" == "0" && -z "$tlow_myfn" && "$rc_tlow_myfn" == "0" ]]; then
    if [[ -z "$tp_cd" && "$rc_tp_cd" == "1" && -z "$tp_miss" && "$rc_tp_miss" == "1" ]]; then
      if [[ "$cv_fn" == "myfn" && "$cv_al" == "alias myal='echo AL'" && "$cv_ext" == "$tp_ext" && "$cv_ext" == */cmd_one ]]; then
        k9_ok=1
      fi
    fi
  fi
fi

# k10: cross-check 4 core hash cases on Git Bash 5.2.26 via stdin script (no cross-mount path args)
"C:/Program Files/Git/bin/bash.exe" -s > "$tmp/c52.out" 2> "$tmp/c52.err" <<'EOS52'
PATH_BACKUP="$PATH"
ctmp=$(mktemp -d)
trap 'rm -rf "$ctmp" >/dev/null 2>&1 || :' EXIT
mkdir -p "$ctmp/A" "$ctmp/B" "$ctmp/PA" "$ctmp/PB" "$ctmp/EXT"
printf '#!/usr/bin/env bash\necho FROM_A\n' > "$ctmp/A/dtp"
printf '#!/usr/bin/env bash\necho FROM_B\n' > "$ctmp/B/dtp"
printf '#!/usr/bin/env bash\necho FROM_PA\n' > "$ctmp/PA/pp"
printf '#!/usr/bin/env bash\necho FROM_PB\n' > "$ctmp/PB/pp"
printf '#!/usr/bin/env bash\necho ONE\n' > "$ctmp/EXT/cmd_one"
printf '#!/usr/bin/env bash\necho TWO\n' > "$ctmp/EXT/cmd_two"
printf '#!/usr/bin/env bash\necho SUBV\n' > "$ctmp/EXT/c_sub"
chmod +x "$ctmp/A/dtp" "$ctmp/B/dtp" "$ctmp/PA/pp" "$ctmp/PB/pp" "$ctmp/EXT/"*

c1=0
PATH="$ctmp/A:$ctmp/B:/usr/bin:/bin"
set -h
hash -r
dtp > "$ctmp/o1.txt"
r1c=$?
IFS= read -r r1 < "$ctmp/o1.txt"
mapfile -t h1 < <(hash -l 2>/dev/null)
rm -f "$ctmp/A/dtp"
dtp > "$ctmp/o2.txt" 2> "$ctmp/e2.txt"
rc2=$?
IFS= read -r e2 < "$ctmp/e2.txt"
hash -r
dtp > "$ctmp/o3.txt"
rc3=$?
IFS= read -r r3 < "$ctmp/o3.txt"
if [[ "$r1c" == "0" && "$r1" == "FROM_A" && "${#h1[@]}" -eq 1 && "${h1[0]}" == *"$ctmp/A/dtp dtp" ]]; then
  if [[ "$rc2" == "127" && ! -s "$ctmp/o2.txt" && "$e2" == *"No such file"* && "$rc3" == "0" && "$r3" == "FROM_B" ]]; then
    c1=1
  fi
fi

c2=0
PATH="$ctmp/PA:$ctmp/PB:/usr/bin:/bin"
hash -r
hash -p "$ctmp/PB/pp" pp
pp > "$ctmp/p1.txt"
IFS= read -r pr < "$ctmp/p1.txt"
mapfile -t b1 < <(hash -l 2>/dev/null)
PATH="$PATH:/nonexistent_918_dir"
mapfile -t a1 < <(hash -l 2>/dev/null)
hash -p "$ctmp/PB/pp" pp
mapfile -t b2 < <(hash -l 2>/dev/null)
PATH="$PATH"
mapfile -t a2 < <(hash -l 2>/dev/null)
if [[ "$pr" == "FROM_PB" && "${#b1[@]}" -eq 1 && "${#a1[@]}" -eq 0 && "${#b2[@]}" -eq 1 && "${#a2[@]}" -eq 0 ]]; then
  c2=1
fi

c3=0
PATH="$ctmp/EXT:/usr/bin:/bin"
hash -r
cmd_one >/dev/null
cmd_two >/dev/null
mapfile -t n2 < <(hash -l 2>/dev/null)
hash -d cmd_one
mapfile -t n1 < <(hash -l 2>/dev/null)
has_one=0
has_two=0
for l in "${n1[@]}"; do
  [[ "$l" == *" cmd_one" ]] && has_one=1
  [[ "$l" == *" cmd_two" ]] && has_two=1
done
hash -r
sv=$(c_sub)
mapfile -t s0 < <(hash -l 2>/dev/null)
if [[ "${#n2[@]}" -eq 2 && "${#n1[@]}" -eq 1 && "$has_one" == "0" && "$has_two" == "1" && "$sv" == "SUBV" && "${#s0[@]}" -eq 0 ]]; then
  c3=1
fi

c4=0
hash -r
set +h
c_nh_off_ok=1
[[ $- != *h* ]] || c_nh_off_ok=0
cmd_one >/dev/null
mapfile -t hn < <(hash -l 2>/dev/null)
set -h
cmd_one >/dev/null
mapfile -t hy < <(hash -l 2>/dev/null)
if [[ "$BASH_VERSION" == 5.2.26* && "$c_nh_off_ok" == "1" && "${#hn[@]}" -eq 0 && "${#hy[@]}" -eq 1 ]]; then
  c4=1
fi

PATH="$PATH_BACKUP"
if [[ "$c1" == "1" && "$c2" == "1" && "$c3" == "1" && "$c4" == "1" ]]; then
  printf 'CROSS52_OK\n'
  exit 0
fi
exit 3
EOS52
rc_c52=$?
c52_out=$(<"$tmp/c52.out")
k10_ok=0
if [[ "$rc_c52" == "0" && ! -s "$tmp/c52.err" && "$c52_out" == "CROSS52_OK" ]]; then
  k10_ok=1
fi

PATH="$orig_path"
ok_all=1
for v in "$k1_ok" "$k2_ok" "$k3_ok" "$k4_ok" "$k5_ok" "$k6_ok" "$k7_ok" "$k8_ok" "$k9_ok" "$k10_ok"; do
  [[ "$v" == "1" ]] || ok_all=0
done
if [[ "$ok_all" != "1" ]]; then
  exit 1
fi
rm -rf "$tmp" >/dev/null 2>&1 || :
trap - EXIT
printf '%s=true\n' \
  hash_list_format_and_hit_path \
  hash_stale_127_and_r_recover \
  hash_p_pin_overrides_path \
  path_assign_and_self_assign_clear \
  hash_d_removes_only_named \
  command_substitution_no_parent_cache \
  hashall_toggle_disables_caching \
  type_t_five_kinds_and_builtin \
  type_at_and_p_flags_and_command_v \
  git_bash_5_2_hash_crosscheck
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
hash_list_format_and_hit_path=true
hash_stale_127_and_r_recover=true
hash_p_pin_overrides_path=true
path_assign_and_self_assign_clear=true
hash_d_removes_only_named=true
command_substitution_no_parent_cache=true
hashall_toggle_disables_caching=true
type_t_five_kinds_and_builtin=true
type_at_and_p_flags_and_command_v=true
git_bash_5_2_hash_crosscheck=true
```

![Bash hash 缓存陈旧失效与 type、command -v 查找差异 终端实测输出截图](/images/bash-hash-cache-path-type-p-command-v-output.png)

前两行验证缓存格式与陈旧缓存失效。`hash_list_format_and_hit_path=true` 确认清空后于当前 shell 直接执行一次 dtprobe 输出 `FROM_A`，`hash -l` 经内建 mapfile 读数组恰好 **1** 项（片段内无外部杂命令污染），行内含 `hash -p` 且以 A 路径加名字结尾；不带选项的 `hash` 输出两行，表头精确是 `hits` 加制表符加 `command`，次行 hits 计数为 1 且含 A 路径。`hash_stale_127_and_r_recover=true` 在保持 PATH 不变下删掉 A 的 dtprobe（B 的同名脚本完好可执行），再在当前 shell 运行得到退出码 **127**、stdout 文件为空、stderr 含 `No such file`；而且失败后查 `hash -l`，指向 A 旧路径的缓存项**依然存在**（Bash 不因 127 失败自动驱逐陈旧项）。执行 `hash -r` 后再运行立刻返回码 0 输出 `FROM_B`，缓存路径也更新为 B——完整解释了「旧终端报错、新开终端正常」的现象与清表原理。

第 3、4 行对比手动钉死路径与 PATH 赋值钩子。`hash_p_pin_overrides_path=true` 在 PATH 中 PA 目录排在 PB 前时执行 `hash -p` 把 `pprobe` 钉到 PB 文件，当前 shell 执行结果却是 **`FROM_PB`** 而非 `FROM_PA`，缓存恰好 1 项且为钉死路径——命中哈希表后 Bash 直接执行缓存路径，跳过 PATH 顺序遍历。`path_assign_and_self_assign_clear=true` 从 1 项缓存出发做两组纯内建实验：给 `PATH` 末尾追加不存在的目录后 `mapfile` 统计从 **1 掉到 0**；重新 `hash -p` 造出 1 项后，只做 `PATH` 原值自赋值（字符串一个字符没变），缓存项数**同样从 1 变成 0**。这证明 Bash 内部 `PATH` 变量钩子只认「是否发生赋值」而不比较值是否变化，从而解释了为何修改 PATH 不怕缓存陈旧、只动磁盘文件不动 PATH 却会残留死缓存。

第 5、6、7 行覆盖单项删除、子 shell 隔离与总开关。`hash_d_removes_only_named=true` 确认 `hash -r` 后表为 0，依次直接执行两个目标脚本 `cmd_one`、`cmd_two` 后表内恰好 **2** 项；`hash -d cmd_one` 返回 0 后剩 **1** 项，`cmd_one` 项消失而 `cmd_two` 保留；对未缓存名字执行 `hash -d` 返回 **rc 1**。`command_substitution_no_parent_cache=true` 先直接跑 `c_direct` 得到 1 条父表缓存，清空后改用 `$(c_subst)` 执行：变量拿到正确输出 `SUBST`，但**父 shell 的 `hash -l` 条目数为 0**——`$(...)` 在 fork 子 shell 里跑，子 shell 对哈希表的写入在退出时随内存销毁，不回传父进程。`hashall_toggle_disables_caching=true` 验证 `set +h` 后 `$-` 不含 `h`，执行 `c_nh` 正常跑但缓存数为 **0**；此时哈希关闭状态下 `hash -r` 和 `hash -p` 返回码**均为 1**（会向 stderr 打印 `hash: hashing disabled`，脚本用 `2>/dev/null` 重定向后保持外层 stderr 干净）；恢复 `set -h` 后再跑则正常入表 1 条。

第 8、9、10 行汇总类型诊断工具与 5.2.26 复核。`type_t_five_kinds_and_builtin=true` 精确核对五个类别单词：`if` 为 `keyword`、`cd` 为 `builtin`、函数 `myfn` 为 `function`、别名 `myal` 为 `alias`、外部脚本为 **`file`**（不是 external），`type` 与 `command` 自身都是 `builtin`（内建诊断直接反映当前 shell 规则），不存在名字 `type -t` 输出空串且返回码非 0（实测 1）。`type_at_and_p_flags_and_command_v=true` 对比同名函数与外部文件并存场景：`type -at` 恰好 **2 行**（先 `function` 后 `file`），而 `type -a` 因打印多行函数体实测有 **7 行**（断言大于 2）不能按行数数来源；`type -P myfn` 跳过函数返回外部路径，`type -p myfn` 返回 rc **0** 却空输出，`type -P cd` 返回 rc **1** 空输出；`command -v` 对函数给裸名 `myfn`、对别名给完整 `alias myal='echo AL'` 定义串、对纯外部命令给路径且与 `type -P` 一致。最后 `git_bash_5_2_hash_crosscheck=true` 在主脚本内通过标准输入脚本调用 Git Bash 5.2.26（`-s` 读 stdin，避免把 Cygwin `/tmp` 路径参数传给 MSYS 子进程导致路径解析错位），子进程断言自身 `BASH_VERSION` 匹配 `5.2.26*`，独立复跑四组核心用例（A 删后 127 与 `hash -r` 恢复 B、`hash -p` 钉死与两种 PATH 赋值清表、`hash -d` 单项删与 `$()` 不回写、`set +h` 与 `set -h` 切换）全部一致，子进程退出码 0、stderr 文件空、stdout 精确为通过标记。

## 常见报错与排查对照

下表汇总了 Bash 命令路径缓存和命令查找工具的典型误用现象。排查「明明在 PATH 里却执行不对或报 127」时，先分清是缓存陈旧、同名函数/别名遮蔽还是 PATH 查找本身的问题。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| rc 127 No such file 但新终端里正常执行 | 当前 shell 的 hash 表残留已删除或移走的旧二进制路径，且未触发自动清表 | 在当前 shell 执行内建 hash -r 或 hash -d 命令名，也可重新赋值一次 PATH |
| hash -d 报错找不到或返回非 0 | 目标名字本就不在 hash 表中，hash -d 对未缓存名字返回退出码 1 | 用 hash -l 先确认条目，或对不存在的项容忍 rc 1 并重定向预期 stderr |
| 统计 hash 缓存条目数比预期多 1 条 | 测试片段里调用了 wc、chmod、cat 等外部命令，它们自身也被缓存进表 | 只用 mapfile 内建读 hash -l 计数，外部准备与 chmod 在 hash -r 前做完 |
| 明明执行了命令，当前 shell hash 表却没有它 | 命令是在 $(...) 命令替换或子 shell 中跑的，缓存修改未合并回父 shell | 测试当前 shell 缓存时在当前 shell 直接执行并重定向输出到文件 |
| type -a 行数远大于实际来源个数 | type -a 会把函数完整定义文本逐行打印，函数不是单行输出 | 改用 type -at 配合 mapfile，每行只输出一个来源类型单词 |
| command -v 拿到函数名或 alias 字符串传给外部工具报错 | command -v 对函数返回函数名，对别名返回 alias 定义串而非文件路径 | 只要真实外部可执行文件绝对路径时改用 type -P 大写选项 |
| hash -p 后命令反而报 No such file | hash -p 不检查目标文件是否存在，钉错了路径仍返回 0 写入缓存 | 钉死前用 [[ -x 路径 ]] 校验文件存在可执行，出错后 hash -d 清除 |

## 命中计数、引号重放、进程继承与缓存全生命周期

进阶脚本深入缓存表内部计数与文件系统语义：`hash` 输出的 hits 列如何变化、`hash -p` 为何把 hits 归零、带斜杠路径为何绕过缓存、`hash -l` 的单引号重放为何能脱离 PATH 执行、幽灵钉死路径、fork 子 shell 与 exec 新 Bash 对缓存的不同继承关系、`type -p` 与 `type -P` 的退出码矩阵，以及钉死缓存面对原地覆盖和函数遮蔽时的完整生命周期。

```bash
#!/usr/bin/env bash
orig_path="$PATH"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp" >/dev/null 2>&1 || :' EXIT
mkdir -p "$tmp/A" "$tmp/B" "$tmp/EXT" "$tmp/dir with space" "$tmp/onlydir"

printf '#!/usr/bin/env bash\necho OK_A\n' > "$tmp/A/tp"
printf '#!/usr/bin/env bash\necho OK_B\n' > "$tmp/B/tp"
printf '#!/usr/bin/env bash\necho ONE\n' > "$tmp/EXT/cmd_one"
printf '#!/usr/bin/env bash\necho TWO\n' > "$tmp/EXT/cmd_two"
printf '#!/usr/bin/env bash\necho F_EXT\n' > "$tmp/EXT/dupcmdA918"
printf '#!/usr/bin/env bash\necho WRAP_EXT\n' > "$tmp/EXT/tool_real"
printf '#!/usr/bin/env bash\necho SP\n' > "$tmp/dir with space/toolx"
printf '#!/usr/bin/env bash\necho CACHED_EXT_OK\n' > "$tmp/onlydir/zzpin918"
chmod +x "$tmp/A/tp" "$tmp/B/tp" "$tmp/EXT/cmd_one" "$tmp/EXT/cmd_two" "$tmp/EXT/dupcmdA918" "$tmp/EXT/tool_real" "$tmp/dir with space/toolx" "$tmp/onlydir/zzpin918"
set -h

# a1: hash raw hits counter increments and hash -p resets hits to 0
PATH="$tmp/A:$tmp/B:/usr/bin:/bin"
hash -r
tp > /dev/null
tp > /dev/null
tp > /dev/null
mapfile -t h3 < <(hash 2>/dev/null)
hash -p "$tmp/B/tp" tp
mapfile -t hp0 < <(hash 2>/dev/null)
tp > "$tmp/a1o.txt"
IFS= read -r a1r < "$tmp/a1o.txt"
mapfile -t h1 < <(hash 2>/dev/null)
a1_ok=0
if [[ "${#h3[@]}" -eq 2 && "${h3[0]}" == $'hits\tcommand' && "${h3[1]}" =~ ^[[:space:]]*3[[:space:]] && "${h3[1]}" == *"$tmp/A/tp"* ]]; then
  if [[ "${hp0[1]}" =~ ^[[:space:]]*0[[:space:]] && "${hp0[1]}" == *"$tmp/B/tp"* && "$a1r" == "OK_B" && "${h1[1]}" =~ ^[[:space:]]*1[[:space:]] ]]; then
    a1_ok=1
  fi
fi

# a2: invoking by explicit path containing a slash bypasses the hash table
hash -r
"$tmp/A/tp" > "$tmp/s1.txt"
rc_s1=$?
"$tmp/dir with space/toolx" > "$tmp/s2.txt"
rc_s2=$?
IFS= read -r s1r < "$tmp/s1.txt"
IFS= read -r s2r < "$tmp/s2.txt"
mapfile -t hs0 < <(hash -l 2>/dev/null)
hash -p "$tmp/B/tp" tp
"$tmp/A/tp" > "$tmp/s3.txt"
IFS= read -r s3r < "$tmp/s3.txt"
mapfile -t hs1 < <(hash -l 2>/dev/null)
a2_ok=0
if [[ "$rc_s1" == "0" && "$rc_s2" == "0" && "$s1r" == "OK_A" && "$s2r" == "SP" && "${#hs0[@]}" -eq 0 ]]; then
  if [[ "$s3r" == "OK_A" && "${#hs1[@]}" -eq 1 && "${hs1[0]}" == *"$tmp/B/tp tp" ]]; then
    a2_ok=1
  fi
fi

# a3: hash -l shell-quotes paths with spaces and eval replay restores a working pin
PATH="/usr/bin:/bin"
hash -r
hash -p "$tmp/dir with space/toolx" toolx
mapfile -t hlq < <(hash -l 2>/dev/null)
saved_line="${hlq[0]}"
hash -r
mapfile -t hz0 < <(hash -l 2>/dev/null)
eval "$saved_line"
mapfile -t hr1 < <(hash -l 2>/dev/null)
toolx > "$tmp/sp_run.txt"
rc_sp=$?
IFS= read -r sp_out < "$tmp/sp_run.txt"
a3_ok=0
if [[ "${#hlq[@]}" -eq 1 && "$saved_line" == *"'"* && "$saved_line" == *"hash -p "* && "${#hz0[@]}" -eq 0 ]]; then
  if [[ "${#hr1[@]}" -eq 1 && "$rc_sp" == "0" && "$sp_out" == "SP" ]]; then
    a3_ok=1
  fi
fi

# a4: hash -p accepts a nonexistent path (rc 0), later exec fails 127 until hash -d
hash -r
hash -p "/nonexistent_918/foo" ghostcmd
rc_hpg=$?
mapfile -t hg1 < <(hash -l 2>/dev/null)
ghostcmd > "$tmp/g_out.txt" 2> "$tmp/g_err.txt"
rc_g=$?
IFS= read -r ge < "$tmp/g_err.txt"
mapfile -t hg_after < <(hash -l 2>/dev/null)
hash -d ghostcmd
rc_dg=$?
mapfile -t hg0 < <(hash -l 2>/dev/null)
hash -d ghostcmd 2>/dev/null
rc_dg2=$?
a4_ok=0
if [[ "$rc_hpg" == "0" && "${#hg1[@]}" -eq 1 && "$rc_g" == "127" && ! -s "$tmp/g_out.txt" && "$ge" == *"No such file"* ]]; then
  if [[ "${#hg_after[@]}" -eq 1 && "$rc_dg" == "0" && "${#hg0[@]}" -eq 0 && "$rc_dg2" == "1" ]]; then
    a4_ok=1
  fi
fi

# a5: fork subshell inherits and isolates hash table; fresh exec bash starts with 0 entries
PATH="$tmp/EXT:/usr/bin:/bin"
hash -r
cmd_one > /dev/null
sub_sees=$( mapfile -t s < <(hash -l 2>/dev/null); printf '%s' "${#s[@]}" )
( hash -r )
mapfile -t p_after_sub_r < <(hash -l 2>/dev/null)
( cmd_two > /dev/null )
mapfile -t p_after_sub_add < <(hash -l 2>/dev/null)
two_in_parent=0
for l in "${p_after_sub_add[@]}"; do
  [[ "$l" == *" cmd_two" ]] && two_in_parent=1
done
ext_init=$(PATH="/usr/bin:/bin" bash --noprofile --norc -c 'mapfile -t a < <(hash -l 2>/dev/null); printf "%s" "${#a[@]}"' 2>/dev/null)
mapfile -t p_final < <(hash -l 2>/dev/null)
a5_ok=0
if [[ "$sub_sees" == "1" && "${#p_after_sub_r[@]}" -eq 1 && "${#p_after_sub_add[@]}" -eq 1 && "$two_in_parent" == "0" ]]; then
  if [[ "$ext_init" == "0" && "${#p_final[@]}" -eq 1 ]]; then
    a5_ok=1
  fi
fi

# a6: lowercase type -p vs uppercase type -P full matrix
PATH="$tmp/EXT:/usr/bin:/bin"
myfn() { echo FN_BODY; }
shopt -s expand_aliases
alias myal='echo AL'
low_nonfile_ok=1
for nm in myfn cd if myal; do
  out_p=$(type -p "$nm" 2>/dev/null); rc_p=$?
  if [[ "$rc_p" != "0" || -n "$out_p" ]]; then low_nonfile_ok=0; fi
done
out_p_ext=$(type -p cmd_one 2>/dev/null); rc_p_ext=$?
out_p_miss=$(type -p zzz_missing_918 2>/dev/null); rc_p_miss=$?
cap_nonfile_ok=1
for nm in myfn cd myal; do
  out_P=$(type -P "$nm" 2>/dev/null); rc_P=$?
  if [[ "$rc_P" != "1" || -n "$out_P" ]]; then cap_nonfile_ok=0; fi
done
out_P_ext=$(type -P cmd_one 2>/dev/null); rc_P_ext=$?
a6_ok=0
if [[ "$low_nonfile_ok" == "1" && "$rc_p_ext" == "0" && "$out_p_ext" == "$tmp/EXT/cmd_one" && "$rc_p_miss" == "1" && -z "$out_p_miss" ]]; then
  if [[ "$cap_nonfile_ok" == "1" && "$rc_P_ext" == "0" && "$out_P_ext" == "$tmp/EXT/cmd_one" ]]; then
    a6_ok=1
  fi
fi

# a7: type -at lists alias, function, file in resolution priority order
alias dupcmdA918='echo F_AL'
function dupcmdA918 { echo F_FN; }
mapfile -t t3 < <(type -at dupcmdA918 2>/dev/null)
tt_one=$(type -t dupcmdA918)
cv_dup=$(command -v dupcmdA918)
tp_dup=$(type -P dupcmdA918)
a7_ok=0
if [[ "${#t3[@]}" -eq 3 && "${t3[0]}" == "alias" && "${t3[1]}" == "function" && "${t3[2]}" == "file" ]]; then
  if [[ "$tt_one" == "alias" && "$cv_dup" == "alias dupcmdA918='echo F_AL'" && "$tp_dup" == "$tmp/EXT/dupcmdA918" ]]; then
    a7_ok=1
  fi
fi

# a8: command -v function name vs type -P real executable path for wrapper bypass
tool_real() { echo WRAP_FN; }
cv_wrap=$(command -v tool_real)
tp_wrap=$(type -P tool_real)
tt_wrap=$(type -t tool_real)
mapfile -t t_wrap < <(type tool_real 2>/dev/null)
tool_real > "$tmp/w_fn.txt"
IFS= read -r w1 < "$tmp/w_fn.txt"
"$tp_wrap" > "$tmp/w_ext.txt"
IFS= read -r w2 < "$tmp/w_ext.txt"
a8_ok=0
if [[ "$cv_wrap" == "tool_real" && "$cv_wrap" != */* && "$tp_wrap" == "$tmp/EXT/tool_real" && -x "$tp_wrap" ]]; then
  if [[ "$tt_wrap" == "function" && "${#t_wrap[@]}" -gt 1 && "${t_wrap[0]}" == "tool_real is a function"* && "$w1" == "WRAP_FN" && "$w2" == "WRAP_EXT" ]]; then
    a8_ok=1
  fi
fi

# a9: pinned cache works outside PATH, reflects in-place file overwrite, survives function shadow
PATH="/usr/bin:/bin"
hash -r
hash -p "$tmp/onlydir/zzpin918" zzpin918
zzpin918 > "$tmp/z1.txt"
rc_z1=$?
IFS= read -r z1 < "$tmp/z1.txt"
printf '#!/usr/bin/env bash\necho CACHED_EXT_V2\n' > "$tmp/onlydir/zzpin918"
zzpin918 > "$tmp/z2.txt"
IFS= read -r z2 < "$tmp/z2.txt"
zzpin918() { echo FN_SHADOW; }
zzpin918 > "$tmp/z3.txt"
IFS= read -r z3 < "$tmp/z3.txt"
mapfile -t hz_sh < <(hash -l 2>/dev/null)
unset -f zzpin918
zzpin918 > "$tmp/z4.txt"
IFS= read -r z4 < "$tmp/z4.txt"
a9_ok=0
if [[ "$rc_z1" == "0" && "$z1" == "CACHED_EXT_OK" && "$z2" == "CACHED_EXT_V2" && "$z3" == "FN_SHADOW" && "${#hz_sh[@]}" -eq 1 ]]; then
  if [[ "$z4" == "CACHED_EXT_V2" ]]; then
    a9_ok=1
  fi
fi

# a10: Git Bash 5.2.26 cross-check of 4 advanced cache and type lookup cases
"C:/Program Files/Git/bin/bash.exe" -s > "$tmp/c52a.out" 2> "$tmp/c52a.err" <<'EOS52A'
set -h
PATH_BACKUP="$PATH"
ctmp=$(mktemp -d)
trap 'rm -rf "$ctmp" >/dev/null 2>&1 || :' EXIT
mkdir -p "$ctmp/A" "$ctmp/B" "$ctmp/sp dir" "$ctmp/ext"
printf '#!/usr/bin/env bash\necho A52\n' > "$ctmp/A/t52"
printf '#!/usr/bin/env bash\necho B52\n' > "$ctmp/B/t52"
printf '#!/usr/bin/env bash\necho SP52\n' > "$ctmp/sp dir/tk52"
printf '#!/usr/bin/env bash\necho EXT52\n' > "$ctmp/ext/f52"
chmod +x "$ctmp/A/t52" "$ctmp/B/t52" "$ctmp/sp dir/tk52" "$ctmp/ext/f52"

d1=0
PATH="$ctmp/A:$ctmp/B:/usr/bin:/bin"
hash -r
t52 >/dev/null
t52 >/dev/null
t52 >/dev/null
mapfile -t h3 < <(hash 2>/dev/null)
hash -p "$ctmp/B/t52" t52
mapfile -t h0 < <(hash 2>/dev/null)
if [[ "${h3[1]}" =~ ^[[:space:]]*3[[:space:]] && "${h0[1]}" =~ ^[[:space:]]*0[[:space:]] && "${h0[1]}" == *"$ctmp/B/t52"* ]]; then
  d1=1
fi

d2=0
PATH="/usr/bin:/bin"
hash -r
hash -p "$ctmp/sp dir/tk52" tk52
mapfile -t hl < <(hash -l 2>/dev/null)
line0="${hl[0]}"
hash -r
eval "$line0"
mapfile -t hr < <(hash -l 2>/dev/null)
tk52 > "$ctmp/sp_o.txt"
rc_sp=$?
IFS= read -r spo < "$ctmp/sp_o.txt"
if [[ "$line0" == *"'"* && "${#hr[@]}" -eq 1 && "$rc_sp" == "0" && "$spo" == "SP52" ]]; then
  d2=1
fi

d3=0
hash -r
hash -p "/no_such_918_bin/x" gh52
rc_p=$?
mapfile -t g1 < <(hash -l 2>/dev/null)
gh52 > "$ctmp/g_out" 2> "$ctmp/g_err"
rc_g=$?
hash -d gh52
rc_d=$?
mapfile -t g0 < <(hash -l 2>/dev/null)
hash -r
"$ctmp/A/t52" > "$ctmp/slash_o.txt"
mapfile -t sl0 < <(hash -l 2>/dev/null)
if [[ "$rc_p" == "0" && "${#g1[@]}" -eq 1 && "$rc_g" == "127" && "$rc_d" == "0" && "${#g0[@]}" -eq 0 && "${#sl0[@]}" -eq 0 ]]; then
  d3=1
fi

d4=0
PATH="$ctmp/ext:/usr/bin:/bin"
f52() { echo FN52; }
tp_f=$(type -p f52 2>/dev/null); rc_tp_f=$?
tP_cd=$(type -P cd 2>/dev/null); rc_tP_cd=$?
tP_f=$(type -P f52 2>/dev/null); rc_tP_f=$?
if [[ "$BASH_VERSION" == 5.2.26* && "$rc_tp_f" == "0" && -z "$tp_f" && "$rc_tP_cd" == "1" && -z "$tP_cd" && "$rc_tP_f" == "0" && "$tP_f" == "$ctmp/ext/f52" ]]; then
  d4=1
fi

PATH="$PATH_BACKUP"
if [[ "$d1" == "1" && "$d2" == "1" && "$d3" == "1" && "$d4" == "1" ]]; then
  printf 'CROSS52_ADV_OK\n'
  exit 0
fi
exit 3
EOS52A
rc_c52a=$?
c52a_out=$(<"$tmp/c52a.out")
a10_ok=0
if [[ "$rc_c52a" == "0" && ! -s "$tmp/c52a.err" && "$c52a_out" == "CROSS52_ADV_OK" ]]; then
  a10_ok=1
fi

PATH="$orig_path"
ok_all=1
for v in "$a1_ok" "$a2_ok" "$a3_ok" "$a4_ok" "$a5_ok" "$a6_ok" "$a7_ok" "$a8_ok" "$a9_ok" "$a10_ok"; do
  [[ "$v" == "1" ]] || ok_all=0
done
if [[ "$ok_all" != "1" ]]; then
  exit 1
fi
rm -rf "$tmp" >/dev/null 2>&1 || :
trap - EXIT
printf '%s=true\n' \
  adv_hits_counter_and_pin_zero_reset \
  adv_slash_path_bypasses_hash_table \
  adv_hash_l_quote_eval_replay \
  adv_hash_p_ghost_pin_and_d_cleanup \
  adv_subshell_vs_exec_cache_inherit \
  adv_type_p_vs_cap_p_matrix \
  adv_type_at_three_sources_priority \
  adv_wrapper_vs_real_binary_path \
  adv_pinned_cache_lifecycle_shadow \
  adv_git_bash_5_2_deep_crosscheck
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_hits_counter_and_pin_zero_reset=true
adv_slash_path_bypasses_hash_table=true
adv_hash_l_quote_eval_replay=true
adv_hash_p_ghost_pin_and_d_cleanup=true
adv_subshell_vs_exec_cache_inherit=true
adv_type_p_vs_cap_p_matrix=true
adv_type_at_three_sources_priority=true
adv_wrapper_vs_real_binary_path=true
adv_pinned_cache_lifecycle_shadow=true
adv_git_bash_5_2_deep_crosscheck=true
```

前两行讲清 hits 计数列与斜杠路径绕过规则。`adv_hits_counter_and_pin_zero_reset=true` 连续三次执行 `tp` 后，`hash` 原始输出的 hits 列精确为 **3** 且路径为 A；随后 `hash -p` 改钉到 B 路径，**还没执行新钉死项前**查看 `hash`，hits 列已被重置为 **0**、路径变 B，运行一次后输出 `OK_B` 且 hits 变回 **1**——证明 `hash` 第一列就是缓存项命中/使用计数，`hash -p` 覆盖时会重新初始化计数。`adv_slash_path_bypasses_hash_table=true` 证明只要命令字带斜杠 `/`，Bash 直接按路径执行文件而不走 PATH 名字查找：显式执行 A 路径和带空格的绝对路径都返回码 0、输出 `OK_A` 与 `SP`，而 `hash -l` 计数仍为 **0**；即便事先 `hash -p` 把名字 `tp` 钉到 B，显式执行 A 的完整路径依然跑出 **A 的 `OK_A`**，且表中钉死项保持 1 条不变——斜杠调用既不读缓存也不写缓存，是临时绕开陈旧缓存执行指定文件的好办法。

第 3、4 行验证 `hash -l` 的 shell 可重放性与 `hash -p` 的不校验边界。`adv_hash_l_quote_eval_replay=true` 给含空格目录路径做 `hash -p` 后，`hash -l` 输出的路径外自动加了**单引号**（`builtin hash -p '含空格路径' 名字` 形式），确保这是合法 shell 命令行；保存该行、`hash -r` 清空（0 项）后用内建 `eval` 重放，缓存恢复为 **1** 项。随后令 `PATH` 只含 `/usr/bin` 与 `/bin`（不含目标空格目录）执行裸名字 `toolx`，依然返回码 0 输出 **`SP`**——再次坐实「哈希表命中即按缓存路径 exec，目标目录可以完全不在 PATH 中」，也解释了 `hash -l` 引号保护的必要性。`adv_hash_p_ghost_pin_and_d_cleanup=true` 把 `hash -p` 钉到不存在的 `/nonexistent_918/foo`：命令返回 **rc 0** 并入表 1 项；随后运行该名字报 **rc 127**、stdout 空、stderr 含 No such file，而失败后的幽灵项**仍留在表中**（计数仍 1）；直到 `hash -d`（rc 0）才清回 0 项，再删一次不存在项则 rc 1。

第 5、6 行把进程继承与大小写 `-p` 矩阵讲透。`adv_subshell_vs_exec_cache_inherit=true` 在父表已有 1 项时验证：`$(...)` 子 shell 内读表看到 **1** 项（fork 复制了父内存哈希表）；`( hash -r )` 子 shell 内清空后父表**仍是 1 项**；`( cmd_two > /dev/null )` 子 shell 内跑另一个外部命令后，父表**仍是 1 项**且不含 `cmd_two`——子 shell 的清表与新增双向都不影响父表。而真正新 `exec` 的外部 `bash --noprofile --norc` 进程初始 `hash -l` 数为 **`0`**：哈希表不随环境变量传给新进程，只随 fork 在内存中复制；且用 `$()` 捕获这次外部探测后父表自身仍保持 1 项不受污染。`adv_type_p_vs_cap_p_matrix=true` 给出本机两版本完全一致的矩阵：小写 `type -p` 对函数、内建、关键字、别名四种非文件命令**全返回 rc 0 且输出为空**，对外部文件返回 rc 0 和绝对路径，对不存在名字返回 **rc 1**；大写 `type -P` 对函数、内建、别名**全返回 rc 1 且输出为空**，只对找到的外部文件给路径与 rc 0。结论是：`type -p` 的退出码回答「该名字是否解析为任意存在的命令」，输出非空才说明是文件；`type -P` 的退出码回答「是否找到外部可执行文件」，判断外部二进制路径必须用 `-P` 或结合输出非空判断。

后三行看三来源优先级、包装绕开与钉死缓存生命周期，并以双端复核收尾。`adv_type_at_three_sources_priority=true` 让 `dupcmdA918` 同时具备别名、函数、外部文件：`type -at` 恰好输出 **3 行**，依次为 **`alias`、`function`、`file`**，不带 `-a` 的 `type -t` 只给 `alias`，`command -v` 返回 `alias dupcmdA918='echo F_AL'` 定义串，`type -P` 跳过别名和函数返回外部文件路径。`adv_wrapper_vs_real_binary_path=true` 模拟函数包装外部程序：`command -v tool_real` 只给无斜杠函数名 `tool_real`（不能当文件路径传给外部工具），`type` 首行以 `tool_real is a function` 开头且多行，而 `type -P` 给出可执行外部路径；执行裸名字得函数输出 `WRAP_FN`，执行 `type -P` 路径得底层 `WRAP_EXT`。`adv_pinned_cache_lifecycle_shadow=true` 演示钉死项四段生命周期：目录不在 PATH 中也能按钉死缓存跑出 `CACHED_EXT_OK`；用内建 printf **原地覆盖同一路径文件内容**后无需清缓存立即跑出 **`CACHED_EXT_V2`**（缓存只记路径字符串，每次 exec 重新打开文件）；定义同名函数后执行变成 `FN_SHADOW` 但缓存项**仍是 1 条**（函数优先级高于外部路径缓存且函数定义不清表）；`unset -f` 删函数后缓存立即重新生效回到 `CACHED_EXT_V2`。最后 `adv_git_bash_5_2_deep_crosscheck=true` 在 Git Bash 5.2.26 子进程独立复核 hits 3 与钉死归 0、空格引号重放脱离 PATH 跑出 `SP52`、幽灵钉死 0/127/`hash -d` 归零与斜杠不入表、以及 `type -p`/`type -P` 非文件退出码差异四组进阶用例，子进程 rc 0、stderr 文件空、stdout 精确为通过标记，证明这些深层语义在 Bash 5.2.26 与 5.3.20 上完全一致。

## 注意事项与适用边界

- 统计 hash 表项数务必用 mapfile 内建配合数组长度，不要用管道接 wc 等外部命令计数——外部命令自身会入缓存表污染计数；准备脚本的 chmod 全部放在 hash -r 之前。
- 测试当前 shell 的缓存行为要在当前 shell 直接执行并重定向到文件，不要用 $(...) 命令替换触发；反之，想在测试后保持父 shell 表干净可用子 shell 或 hash -r 收尾。
- hash -p 不验证目标文件是否存在且优先级高于 PATH 顺序，只在没有同名函数或别名遮蔽时按缓存路径生效；脚本里手动钉路径前建议先用 [[ -x 路径 ]] 校验。
- 带斜杠的命令路径（如 ./tool 或绝对路径）绕过哈希缓存，临时排障想强制运行某目录下的二进制可直接用绝对路径调用；跨 Bash 版本行为本文已在 5.3 与 5.2 双端核对。

