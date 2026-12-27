---
title: Bash 条件测试辨析：-v 存在性、-ef 与字典序比较
slug: bash-conditional-v-existence-ef-nt-string-lt
summary: 分清 -v 与 -n 的定义边界、-ef/-nt 比较规则以及字符串小于号与数值比较差异。
category: terminal-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-09-11'
publishedAt: '2026-09-11'
tags:
- bash
- shell
- test
- linux
- scripting
---

写 Bash 部署或检查脚本时，很多人习惯拿判字符串非空的 -n 去判断数组下标或可选参数有没有传，或者把双括号里的 < 当成数字比大小，结果空字符串元素被误判成「没设置」，10 小于 2 被当成「真」；本文在 Bash 5.3.20 与 Git Bash 5.2.26 双版本实测 -v、文件属性和比较运算符的真实语义。

最核心的分野是「是否定义过」与「内容是否为空」：`-v` 测试变量名或数组下标是否已被赋值存在，`-n` 与 `-z` 只看字符串长度是否非零或为零。元素赋空串后 -v 为真而 -n 为假；未设置下标则 -v 为假。开启 `set -u` 后直接展开未设置标量做 -n 测试会触发未绑定变量报错并写入 stderr，而 `[[ -v 变量名 ]]` 只安静返回假、stderr 零字节，所以可选参数应先用 -v 守卫。

文件测试也要区分「文件类型/长度」与「底层文件身份/修改时间」：-e、-f、-d 只看路径是否存在及类型，-s 要求普通内容长度大于零（零字节文件存在但 -s 为假）；-ef 比较的是 inode 与设备层面的同一文件身份，硬链接即使文件名完全不同 -ef 也为真，而内容相同的两份独立文件 -ef 为假。-nt 与 -ot 对都存在的文件是严格大于/小于修改时间的比较（相等时两者都为假，连自身比较都为假），但它们对「路径不存在」的一侧有特殊默认规则，不能当成纯粹的时间大小函数用。

最后是字符串排序和数值比较的鸿沟：在双括号 `[[ ]]` 内，尖括号 < 是字符串字典序比较且受 LC_COLLATE 影响（脚本里显式 export LC_ALL=C 后按纯 ASCII 字节序排，大写 B 排在小写 a 前面），-lt 才是整数比较。而单括号 `[ ]` 更危险——尖括号在单括号里仍是 shell 的重定向符号，写错形式不仅会算错值，还会悄悄在磁盘上创建空文件。

## 操作与核心参数

下面这段 Bash 代码在 mktemp 临时目录里准备空数组元素、普通文件与硬链接，并用固定 touch 时间戳演示 -v、-n、-s、-ef、-nt 以及字符串小于号和 -lt 的返回码差异。所有输出里的数字都是 Bash 命令退出码：0 表示条件成立（真），1 表示条件不成立（假），最后一行特意注明这一点避免读反。

```bash
#!/usr/bin/env bash
export LC_ALL=C
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

arr=('' 'val')
printf 'check1 v0=%s n0=%s\n' "$( [[ -v 'arr[0]' ]]; echo $? )" "$( [[ -n ${arr[0]} ]]; echo $? )"
printf 'check2 v9=%s\n' "$( [[ -v 'arr[9]' ]]; echo $? )"

unset demo_u
( set -u; [[ -v demo_u ]] ) 2>/dev/null
printf 'check3 set_u_v_rc=%s\n' "$?"

touch "$tmp/empty_f"
printf 'abc' > "$tmp/full_f"
ln "$tmp/full_f" "$tmp/hl"
printf 'check4 e=%s s_empty=%s s_full=%s\n' "$( [[ -e $tmp/empty_f ]]; echo $? )" "$( [[ -s $tmp/empty_f ]]; echo $? )" "$( [[ -s $tmp/full_f ]]; echo $? )"
printf 'check5 ef_hl=%s ef_dot=%s\n' "$( [[ $tmp/full_f -ef $tmp/hl ]]; echo $? )" "$( [[ $tmp/full_f -ef $tmp/./full_f ]]; echo $? )"

touch -t 202001010000.00 "$tmp/old"
touch -t 202401010000.00 "$tmp/new"
printf 'check6 new_nt_old=%s self_nt=%s\n' "$( [[ $tmp/new -nt $tmp/old ]]; echo $? )" "$( [[ $tmp/old -nt $tmp/old ]]; echo $? )"

printf 'check7 a_lt_B=%s B_lt_a=%s 10_lt_2_str=%s 10_lt_2_num=%s\n' "$( [[ 'a' < 'B' ]]; echo $? )" "$( [[ 'B' < 'a' ]]; echo $? )" "$( [[ '10' < '2' ]]; echo $? )" "$( [[ 10 -lt 2 ]]; echo $? )"
printf 'check8 note=bash_rc_0_means_true\n'
```

| 实测边界与注意事项 | 含义与比较对象 | 实测边界与注意事项 |
|---|---|---|
| `-v` 测试：变量或数组下标是否已赋值 | 判断标量变量、数组元素下标或关联数组键是否已被赋值定义 | 变量值为空串时 -v 仍为真；未加下标的数组名等价于测下标 0；`set -u` 下测试未定义名安全无报错 |
| `-n 串` 与 `-z 串` 长度测试组合 | -n 测试字符串长度大于 0，-z 测试长度恰好等于 0 | 纯空格或制表符字符串长度非零所以 -n 为真；未设置变量在 `set -u` 下展开会报未绑定错误 |
| `-e`、`-f`、`-d` 文件存在与类型判断 | 分别测试给定路径是否存在、是否为普通文件以及是否为目录类型 | 已存在的零字节文件 -e 与 -f 都为真；目录上 -f 为假；不存在的路径三者全为假 |
| `-s` 测试：文件存在且内容字节数大于零 | 测试目标文件存在并且其文件内容大小严格大于零字节 | 刚 touch 出来的零字节文件 -s 为假（rc 为 1），写入任意字节后 -s 才变为真 |
| `-ef` 测试：两路径是否指向同一底层文件 | 比较左右两个路径是否指向同一设备上的同一 inode 文件 | 同路径不同拼写、硬链接之间都为真且对称；内容相同的不同文件为假；目录自身比较为真 |
| `-nt` 与 `-ot` 修改时间比较 | 比较两路径 mtime 的新旧先后，严格大于与严格小于 | 相等 mtime 或自身比较两者全为假；一侧路径缺失时存在不对称默认真值规则需特别留意 |
| 字符串 `<` 与整数 `-lt` 比较符 | 前者按 LC_COLLATE 排字符串顺序，后者按整数算术值比大小 | C locale 下 a 排在 B 后所以 a 小于 B 不成立；数字 10 与 2 用尖括号比较会得到字典序结果 |

## 脚本参数与缓存产物判断的安全写法

设想你在维护一个跨平台 CI 构建缓存脚本：调用方可以传一串可选的文件后缀参数，脚本要检查某个后缀对应的缓存目录和索引文件是否就绪，若未就绪则生成索引；同时脚本还维护一个标记文件用于判断源码产物是否比上次构建更新，并用版本号或分支字符串做排序分流。如果全部用 `[ -n $1 ]` 加裸尖括号来写，一旦调用方传入显式空字符串表示「这一档配置留空但位置保留」，或者把索引数组中间某个下标 unset 掉，脚本就会做出错误分支选择；开启 `set -u` 后更可能在读取缺省参数时直接以 unbound variable 崩溃退出。

在数组与参数处理上，请把「这一位是否被显式传过值」和「传进来的值是否非空」拆成两个独立判断。比如参数数组 `args=('' 'val')` 的第 0 位是空字符串：用带引号的 `[[ -v 'args[0]' ]]` 判断能正确得到存在（返回码 0），说明调用方确实传了第 0 位，只是值留空；只有当你确实要求内容非空时才叠加 `[[ -n ${args[0]} ]]`。下标统一写成 `${args[0]}` 花括号形式，绝对不要写 `$args[1]` 这种不带花括号的写法——Bash 会把它解析成 `$args`（即第 0 个元素）再拼上字面字符 `[1]`，我们的测试实测它展开成了 `'only0[1]'` 这样的怪字符串。在 `set -u` 开启的分支里，读取可选下标的标准安全写法是先 `if [[ -v 'args[1]' ]]; then` 包住 `${args[1]}` 的展开，不存在时走默认值分支，实测这种写法退出码为 0 且 stderr 完全为空。

文件与缓存新鲜度判断方面，先用 `[[ -e "$dir" && -d "$dir" ]]` 确认目录存在且类型对，再决定 mkdir 或清理；判断产物非空用 `-s` 而不是只看 `-e`——因为 touch 或重定向失败留下的零字节占位文件 `-e` 也为真，`-s` 才会准确排除它。若硬链接或符号链接旁路复杂，判断「两份内容是不是同一份底层文件」用 `-ef` 比用 `cmp` 读全文件更快（它只查文件元数据 inode/设备号，不需要读文件内容），且同一文件经 `./` 等不同路径拼写也能识别。对于 mtime 新旧判断，因为 `-nt` 和 `-ot` 在「右侧路径不存在」时有特殊返回值，凡要求两边文件都必须已存在才有意义的场景，请显式写成 `[[ -e "$src" && -e "$ref" && "$src" -nt "$ref" ]]`，不要把路径缺失的默认行为误当成正常的新旧关系。

字符串排序与数值比较分流时，只要涉及 `<` 字典序，就在脚本顶部或对应子 shell 里显式 `export LC_ALL=C`，保证在任何服务器本地语言环境下都按同一套 ASCII 字节序比较；凡是端口号、重试次数、文件大小这类整数阈值，一律使用 `-lt`、`-le`、`-gt`、`-ge` 并确保传入值确实只含十进制数字（警惕前导零被当八进制解析，例如 010 会被当成 8）。测试脚本执行环境方面，本文所有沙盒与核心代码都在 Cygwin Bash 5.3.20 和 Git for Windows 自带的 MSYS Bash 5.2.26 上实际运行并逐字节比对通过，同时避免使用 Bash 5.3 独有的新特性，保证两个版本下结论一致。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
#!/usr/bin/env bash
export LC_ALL=C
set +e
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

keys=()
codes=()

run_check() {
  local key="$1" fn="$2"
  "$fn"
  local rc=$?
  keys+=("$key")
  if [ "$rc" -eq 0 ]; then
    codes+=(0)
  else
    codes+=(1)
  fi
}

c1() {
  local u_demo=''
  unset u_demo
  [[ ! -v u_demo ]] || return 1
  u_demo=''
  [[ -v u_demo ]] || return 1
  [[ ! -n "$u_demo" ]] || return 1
  [[ -z "$u_demo" ]] || return 1
  u_demo='x'
  [[ -n "$u_demo" && ! -z "$u_demo" ]] || return 1
  return 0
}

c2() {
  local -a arr=('' 'val')
  [[ -v 'arr[0]' ]] || return 1
  [[ ! -n "${arr[0]}" ]] || return 1
  [[ -z "${arr[0]}" ]] || return 1
  [[ -v 'arr[1]' && -n "${arr[1]}" ]] || return 1
  [[ ! -v 'arr[9]' ]] || return 1
  return 0
}

c3() {
  local -a arr=('' 'val')
  [[ -v arr[0] ]] || return 1
  [[ -v arr ]] || return 1
  unset 'arr[0]'
  [[ ! -v 'arr[0]' && ! -v arr ]] || return 1
  [[ -v 'arr[1]' ]] || return 1
  [ "${#arr[@]}" -eq 1 ] || return 1
  return 0
}

c4() {
  local -A h=([empty]='' [full]='x')
  [[ -v 'h[empty]' ]] || return 1
  [[ ! -n "${h[empty]}" && -z "${h[empty]}" ]] || return 1
  [[ -v 'h[full]' && -n "${h[full]}" ]] || return 1
  [[ ! -v 'h[missing]' ]] || return 1
  return 0
}

c5() {
  if ( set -u; [[ -v missing_u_var_xyz ]] ) 2>"$tmp/v_err"; then
    return 1
  fi
  [[ ! -s "$tmp/v_err" ]] || return 1
  if ( set -u; [[ -n $missing_u_var_xyz ]] ) 2>"$tmp/n_err"; then
    return 1
  fi
  [[ -s "$tmp/n_err" ]] || return 1
  return 0
}

c6() {
  touch "$tmp/empty_f" || return 1
  mkdir "$tmp/subdir" || return 1
  printf 'abc' > "$tmp/full_f" || return 1
  [[ -e "$tmp/empty_f" && -f "$tmp/empty_f" && ! -s "$tmp/empty_f" ]] || return 1
  [[ -e "$tmp/subdir" && -d "$tmp/subdir" && ! -f "$tmp/subdir" ]] || return 1
  [[ -s "$tmp/full_f" ]] || return 1
  [[ ! -e "$tmp/missing_f" && ! -s "$tmp/missing_f" ]] || return 1
  return 0
}

c7() {
  printf 'abc' > "$tmp/full_f" || return 1
  printf 'abc' > "$tmp/other_f" || return 1
  [[ $tmp/full_f -ef $tmp/./full_f ]] || return 1
  [[ ! $tmp/full_f -ef $tmp/other_f ]] || return 1
  ln "$tmp/full_f" "$tmp/hl" 2>"$tmp/ln_err" || return 1
  [[ ! -s "$tmp/ln_err" ]] || return 1
  [[ $tmp/full_f -ef $tmp/hl ]] || return 1
  return 0
}

c8() {
  touch -t 202001010000.00 "$tmp/old1" "$tmp/old2" || return 1
  touch -t 202401010000.00 "$tmp/new1" || return 1
  [[ $tmp/new1 -nt $tmp/old1 ]] || return 1
  [[ $tmp/old1 -ot $tmp/new1 ]] || return 1
  [[ ! $tmp/old1 -nt $tmp/old1 && ! $tmp/old1 -ot $tmp/old1 ]] || return 1
  [[ ! $tmp/old1 -nt $tmp/old2 && ! $tmp/old1 -ot $tmp/old2 ]] || return 1
  return 0
}

c9() {
  [[ ! 'a' < 'B' ]] || return 1
  [[ 'B' < 'a' ]] || return 1
  [[ '10' < '2' ]] || return 1
  [[ ! 10 -lt 2 ]] || return 1
  [[ 2 -lt 10 ]] || return 1
  return 0
}

c10() {
  local -a earr=()
  [[ ! -v earr && ! -v 'earr[0]' ]] || return 1
  earr=('')
  [[ -v earr && -v 'earr[0]' ]] || return 1
  [[ -z "${earr[0]}" ]] || return 1
  return 0
}

run_check 'scalar_unset_vs_empty_string' c1
run_check 'array_empty_element_v_vs_n' c2
run_check 'array_unquoted_and_index_zero_semantics' c3
run_check 'assoc_array_empty_vs_missing_key' c4
run_check 'set_u_v_guard_avoids_unbound_stderr' c5
run_check 'file_e_f_d_s_type_and_size_flags' c6
run_check 'ef_hardlink_and_path_alias_vs_content' c7
run_check 'nt_ot_fixed_timestamps_strict_order' c8
run_check 'c_locale_lt_vs_numeric_lt_direction' c9
run_check 'empty_array_v_false_until_element_set' c10

bad=0
for code in "${codes[@]}"; do
  if [ "$code" -ne 0 ]; then
    bad=$((bad + 1))
  fi
done
if [ "${#keys[@]}" -ne 10 ] || [ "$bad" -ne 0 ]; then
  exit 1
fi
for k in "${keys[@]}"; do
  printf '%s=true\n' "$k"
done
exit 0
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
scalar_unset_vs_empty_string=true
array_empty_element_v_vs_n=true
array_unquoted_and_index_zero_semantics=true
assoc_array_empty_vs_missing_key=true
set_u_v_guard_avoids_unbound_stderr=true
file_e_f_d_s_type_and_size_flags=true
ef_hardlink_and_path_alias_vs_content=true
nt_ot_fixed_timestamps_strict_order=true
c_locale_lt_vs_numeric_lt_direction=true
empty_array_v_false_until_element_set=true
```

![Bash 条件测试辨析：-v 存在性、-ef 与字典序比较 终端实测输出截图](/images/bash-conditional-v-existence-ef-nt-string-lt-output.png)

前五项围绕 `-v` 与 `-n/-z` 的定义/长度边界展开。`scalar_unset_vs_empty_string=true` 跟踪一个标量从 `unset` 到赋空串再到赋字符 x 的全过程：unset 后 `-v` 为假，赋空串后 `-v` 为真而 `-n` 为假、`-z` 为真，赋 x 后 `-n` 变真 `-z` 变假。`array_empty_element_v_vs_n=true` 在普通数组 `('' 'val')` 上验证：第 0 位显式赋了空串，所以 `-v 'arr[0]'` 为真、`-n` 为假、`-z` 为真；第 1 位是 `'val'` 则 `-v` 与 `-n` 同真；第 9 位从未设置所以 `-v` 为假。`assoc_array_empty_vs_missing_key=true` 对关联数组同样成立：键 empty 存在但值为空串时 `-v` 真 `-z` 真，键 missing 不存在时 `-v` 假——可见 `-v` 眼里只有「键/下标是否存在赋值记录」。

`array_unquoted_and_index_zero_semantics=true` 与 `empty_array_v_false_until_element_set=true` 补上了数组名的两个特殊细节。第一，不加下标的 `[[ -v arr ]]` 在普通数组里等价于测试下标 0：数组 `('' 'val')` 里 `-v arr` 为真（未加引号的 `-v arr[0]` 本机实测同样为真，正文统一推荐加引号写法更清晰），但当我们 `unset 'arr[0]'` 挖掉第 0 位后，`-v 'arr[0]'` 和 `-v arr` 一起变假，而 `'arr[1]'` 仍为真，数组长度 `${#arr[@]}` 变成 1——Bash 的索引数组 unset 单个元素**不会**把后面的元素往前补位重编号！第二，仅仅写 `declare -a earr=()` 声明一个空数组时，`-v earr` 和 `-v 'earr[0]'` **都为假**（因为没有任何元素被赋值），直到给 `earr` 赋一个空串元素（下标 0 为 `''`）后两者才同时变真，且该元素 `-z` 为真。

`set_u_v_guard_avoids_unbound_stderr=true` 直接测量 stderr 字节数特征：在 `set -u` 子 shell 里测试未定义变量的 `-v`，子 shell 返回码为非零（因为变量未设置条件不成立），但重定向到文件的 stderr 大小为 0 字节（完全无报错输出）；同样环境下改用 `-n $missing_u_var_xyz` 测试未定义变量，子 shell 以非零码退出且 stderr 文件大小**大于 0 字节**，里面写的是 unbound variable 报错。这一条就是生产脚本开启 `set -u` 后所有可选参数守卫都应该用 `-v` 而不是 `-n` 的硬核理由。

文件与比较四行分别对应 `file_e_f_d_s_type_and_size_flags=true`、`ef_hardlink_and_path_alias_vs_content=true`、`nt_ot_fixed_timestamps_strict_order=true`、`c_locale_lt_vs_numeric_lt_direction=true`。零字节文件满足 `-e` 与 `-f` 但不满足 `-s`，写入 3 字节内容后 `-s` 转真；目录满足 `-d` 与 `-e` 而不满足 `-f`；不存在路径的 `-e` 与 `-s` 都是假。`-ef` 方面，同一路径加 `./` 拼写比较为真，用 `ln` 在本机 NTFS 临时目录成功创建的硬链接与原文件 `-ef` 也为真，而内容同样为 abc 的另一独立文件 `-ef` 为假。固定用 `touch -t` 写入 2020 与 2024 两个确定时间戳后，新文件 `-nt` 旧文件为真、旧文件 `-ot` 新文件为真，而自身与自身比、以及两个 mtime 相同的文件互比 `-nt` 和 `-ot` 全为假（严格大小不含相等）。最后在 LC_ALL=C 下字符串 `'a' < 'B'` 为假（ASCII 97 > 66）、`'B' < 'a'` 为真、`'10' < '2'` 字典序为真，但数值 `10 -lt 2` 为假、`2 -lt 10` 为真，一正一反把两种比较的界限划得很清楚。

## 常见报错与排查对照

下面这张对照表汇总 Bash 条件测试中七类最常见的误用现象与排查方法，覆盖 -v 与 -n 混淆、数组下标展开写法错误、set -u 未绑定崩溃、零字节占位文件、-nt 缺失路径歧义、字典序比数字以及单括号重定向副作用。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 显式传了空字符串却被当成未传参数 | 把 -n（字符串非空）当成「参数或数组下标是否存在」使用 | 改用 -v 判断是否存在赋值记录；确需内容非空时再叠加 -n 检查 |
| 开启 set -u 后条件判断行直接报错退出 | 对未设置变量做 -n 展开触发 unbound variable 并写 stderr | 先用 `[[ -v var ]]` 或 `[[ -v ... ]]` 带引号下标形式守卫，再展开变量值 |
| `$arr[1]` 比较或赋值结果不符合预期 | 漏写花括号导致展开成第 0 个元素值拼接字面量方括号 | 数组下标展开一律写 `${arr[1]}`；`[[ -v ... ]]` 里下标写带引号的 `arr[1]` 形式 |
| 零字节占位文件通过了文件就绪检查 | 只用 `-e` 检查路径存在，没检查内容大小是否大于零 | 改用 `-s` 检查非空文件；目录存在性检查则搭配 `-d` 与 `-e` |
| 用 -nt 判断新鲜度时文件不存在也得真 | Bash 的 `-nt` 在左存在右缺失时返回真，语义不同于纯时间比较 | 两侧文件都必须存在时显式加上 `-e` 条件再组合 `-nt` 或 `-ot` |
| 字符串用尖括号比版本号或数字大小出错 | 把双括号 `<` 当成整数比较，且在非 C locale 下排序规则还会变 | 整数大小改用 `-lt`；字符串排序比较前显式设置 LC_ALL=C 环境变量 |
| 写字符串大于比较后目录里多出陌生空文件 | 在单括号 `[ ... ]` 内未转义使用大于号触发了 shell 输出重定向 | 统一改用双括号 `[[ ]]` 做字符串比较，避免单括号重定向副作用 |

## 退出码反向直觉、缺失文件与单括号重定向陷阱

进阶脚本把基础结论推进到更容易在复杂脚本里踩雷的角落：-nt/-ot 遇到缺失文件时的非对称真值表、-lt 操作数的八进制/十六进制字面量与前导零解析、未加引号的标识符操作数被当成变量名求值、单括号大于号真实创建磁盘文件与双括号的对比、set -u 下数组守卫与不带花括号的索引展开副作用、-ef 对称性与亚秒级 mtime 精度，以及 C locale 下字典序的前缀规则。全部断言都在 Bash 5.3.20 与 5.2.26 双版本通过。

```bash
#!/usr/bin/env bash
export LC_ALL=C
set +e
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

keys=()
codes=()

run_check() {
  local key="$1" fn="$2"
  "$fn"
  local rc=$?
  keys+=("$key")
  if [ "$rc" -eq 0 ]; then
    codes+=(0)
  else
    codes+=(1)
  fi
}

a1() {
  touch "$tmp/old1" || return 1
  [[ $tmp/old1 -nt $tmp/miss_a ]] || return 1
  [[ ! $tmp/miss_a -nt $tmp/old1 ]] || return 1
  [[ ! $tmp/old1 -ot $tmp/miss_a ]] || return 1
  [[ $tmp/miss_a -ot $tmp/old1 ]] || return 1
  [[ ! $tmp/miss_a -nt $tmp/miss_b ]] || return 1
  [[ ! $tmp/miss_a -ot $tmp/miss_b ]] || return 1
  return 0
}

a2() {
  [[ ! 010 -lt 9 ]] && return 1
  [[ 010 -lt 9 ]] || return 1
  [[ 010 -eq 8 ]] || return 1
  [[ 0x10 -eq 16 ]] || return 1
  [[ ! 0x10 -lt 16 ]] || return 1
  [[ ! 10 -eq 010 ]] || return 1
  return 0
}

a3() {
  unset word_op
  [[ word_op -lt 2 ]] || return 1
  word_op=5
  [[ ! word_op -lt 2 ]] || return 1
  if ( set -u; unset word_op; [[ word_op -lt 2 ]] ) 2>"$tmp/arith_u_err"; then
    return 1
  fi
  [[ -s "$tmp/arith_u_err" ]] || return 1
  return 0
}

a4() {
  ( cd "$tmp" && [ abc > sb_out.txt ] ) 2>"$tmp/sb_err" || return 1
  [[ -f "$tmp/sb_out.txt" && ! -s "$tmp/sb_out.txt" && ! -s "$tmp/sb_err" ]] || return 1
  if ( cd "$tmp" && [ 10 \> 2 ] ) 2>"$tmp/sb_gt_err"; then
    return 1
  fi
  [[ ! -s "$tmp/sb_gt_err" ]] || return 1
  ( cd "$tmp" && [[ 'b' > 'a' ]] ) 2>"$tmp/db_err" || return 1
  [[ ! -s "$tmp/db_err" ]] || return 1
  [[ ! -e "$tmp/a" ]] || return 1
  [[ ! -e "$tmp/2" ]] || return 1
  return 0
}

a5() {
  (
    set -u
    args=('only0')
    if [[ -v 'args[1]' ]]; then
      exit 1
    fi
    [[ ! -v 'args[1]' ]] || exit 1
    x=fallback
    if [[ -v 'args[1]' ]]; then
      x=${args[1]}
    fi
    [[ $x == fallback ]] || exit 1
    exit 0
  ) 2>"$tmp/guard_err"
  [ "$?" -eq 0 ] || return 1
  [[ ! -s "$tmp/guard_err" ]] || return 1
  if ( set -u; args=('only0'); [[ -n ${args[1]} ]] ) 2>"$tmp/unguard_err"; then
    return 1
  fi
  [[ -s "$tmp/unguard_err" ]] || return 1
  local -a b=('only0')
  [[ $b[1] == 'only0[1]' ]] || return 1
  return 0
}

a6() {
  printf 'abc' > "$tmp/src_f" || return 1
  ln "$tmp/src_f" "$tmp/hl_f" 2>"$tmp/ln_err" || return 1
  mkdir "$tmp/dir_f" || return 1
  [[ $tmp/src_f -ef $tmp/hl_f && $tmp/hl_f -ef $tmp/src_f ]] || return 1
  [[ -f "$tmp/hl_f" && ! -d "$tmp/hl_f" && -s "$tmp/hl_f" ]] || return 1
  [[ $tmp/dir_f -ef $tmp/dir_f ]] || return 1
  [[ ! $tmp/src_f -ef $tmp/dir_f ]] || return 1
  return 0
}

a7() {
  printf 'a' > "$tmp/t1" || return 1
  printf 'b' > "$tmp/t2" || return 1
  touch -d '2024-01-01 00:00:00.10' "$tmp/t1" 2>"$tmp/te1" || return 1
  touch -d '2024-01-01 00:00:00.20' "$tmp/t2" 2>"$tmp/te2" || return 1
  [[ ! -s "$tmp/te1" && ! -s "$tmp/te2" ]] || return 1
  [[ $tmp/t1 -ot $tmp/t2 && ! $tmp/t1 -nt $tmp/t2 ]] || return 1
  return 0
}

a8() {
  printf 'hello' > "$tmp/real_f" || return 1
  ln "$tmp/real_f" "$tmp/link_name_f" 2>"$tmp/ln8_err" || return 1
  [[ -e "$tmp/link_name_f" && -f "$tmp/link_name_f" && -s "$tmp/link_name_f" && ! -d "$tmp/link_name_f" ]] || return 1
  ( cd "$tmp" && [[ -d . && -e . && -d ./. ]] ) || return 1
  return 0
}

a9() {
  local ws='   '
  [[ -v ws && -n "$ws" && ! -z "$ws" ]] || return 1
  local tab_s=$'\t'
  [[ -v tab_s && -n "$tab_s" && ! -z "$tab_s" ]] || return 1
  local u_late='abc'
  unset u_late
  [[ ! -v u_late && ! -n "$u_late" ]] || return 1
  return 0
}

a10() {
  [[ 'ab' < 'abc' ]] || return 1
  [[ ! 'abc' < 'ab' ]] || return 1
  [[ 'A' < 'a' && 'Z' < 'a' ]] || return 1
  [[ '10' < '9' ]] || return 1
  [[ ! 10 -lt 9 && 9 -lt 10 ]] || return 1
  return 0
}

run_check 'nt_ot_missing_operand_asymmetry' a1
run_check 'lt_operand_base_prefix_octal_hex' a2
run_check 'lt_identifier_operand_variable_value' a3
run_check 'single_bracket_gt_redirection_vs_double' a4
run_check 'set_u_array_guard_and_unbraced_index' a5
run_check 'ef_symmetry_hardlink_and_dir_exclusion' a6
run_check 'nt_ot_subsecond_mtime_precision' a7
run_check 'hardlink_file_flags_and_dot_dir' a8
run_check 'whitespace_tab_n_z_and_unset_v' a9
run_check 'c_locale_prefix_and_ascii_lt_order' a10

bad=0
for code in "${codes[@]}"; do
  if [ "$code" -ne 0 ]; then
    bad=$((bad + 1))
  fi
done
if [ "${#keys[@]}" -ne 10 ] || [ "$bad" -ne 0 ]; then
  exit 1
fi
for k in "${keys[@]}"; do
  printf '%s=true\n' "$k"
done
exit 0
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
nt_ot_missing_operand_asymmetry=true
lt_operand_base_prefix_octal_hex=true
lt_identifier_operand_variable_value=true
single_bracket_gt_redirection_vs_double=true
set_u_array_guard_and_unbraced_index=true
ef_symmetry_hardlink_and_dir_exclusion=true
nt_ot_subsecond_mtime_precision=true
hardlink_file_flags_and_dot_dir=true
whitespace_tab_n_z_and_unset_v=true
c_locale_prefix_and_ascii_lt_order=true
```

第一组把 `-nt` 与 `-ot` 的缺失文件边界彻底测清。`nt_ot_missing_operand_asymmetry=true` 对一个真实存在的文件和从不存在的路径做矩阵测试，结果精确为：存在的文件 `-nt` 不存在的路径返回真（rc 0）；反过来不存在路径 `-nt` 存在的文件返回假（rc 1）；存在的文件 `-ot` 不存在路径返回假（rc 1）；而不存在路径 `-ot` 存在的文件返回**真**（rc 0）；两个都不存在的路径互相比 `-nt` 和 `-ot` 又都为假（rc 1）。这个看似绕口的规则可以记成一句话：`-nt` 把「右不存在」算作左侧更新（方便新建产物触发重建），`-ot` 把「左不存在」算作左侧更旧——所以在脚本里只要语义要求两边都存在，就绝不要省略 `-e` 前置条件去赌这个默认规则。`nt_ot_subsecond_mtime_precision=true` 还验证了 mtime 比较不是只精确到整秒：用 `touch -d` 分别写入 `.10` 秒与 `.20` 秒的两个文件，前者 `-ot` 后者为真、`-nt` 为假，说明 Bash 按底层 stat 的完整时间精度比较。

第二组剖析 `-lt` 与 `>` 操作数解析的隐藏规则。`lt_operand_base_prefix_octal_hex=true` 证明 `-lt` 和 `-eq` 的整数操作数走的是 Bash 算术字面量规则而不是十进制字符串解析：`010 -lt 9` 为真，因为前导零让 `010` 按八进制解析成十进制 8（8 小于 9，且 `010 -eq 8` 成立而十进制 10 与 `010` 的 `-eq` 不成立）；`0x10 -eq 16` 成立且 `0x10 -lt 16` 不成立，说明 `0x` 前缀按十六进制解析。所以处理外部传入可能带前导零的编号（如 010 号工单）时不能直接丢给 `-lt` 比大小。`lt_identifier_operand_variable_value=true` 揭示另一个算术求值特性：如果操作数写一个合法的变量标识符名字（测试里先 unset 它），`-lt` 会把它当算术变量求值——未设置时数值按 0 算，所以该标识符 `-lt 2` 返回真且 stderr 为空；当给同名变量赋值为 5 后，同一个表达式立刻变成假（5 不小于 2）；而在 `set -u` 下对未定义标识符做 `-lt` 算术求值会触发未绑定变量错误并产生非空 stderr。

`single_bracket_gt_redirection_vs_double=true` 用磁盘文件证据展示单双括号的本质区别。在子 shell 里切到临时目录执行 `[ abc > sb_out.txt ]`：shell 先把大于号解释成标准输出重定向并创建空文件，然后实际执行的只是 `[ abc ]`（测试字符串 abc 非空，结果为真），于是整条命令退出码为 **0**，磁盘上确实多出一个 `-f` 为真而 `-s` 为假的零字节文件，stderr 还是干净的——如果没人检查目录变化，这个副作用能潜伏很久。对照组里 `[ 10 \> 2 ]`（把大于号转义成普通参数传给 `[`）执行真正的字符串比较，10 的字典序不在 2 后面所以退出码非零，且没有产生目标文件；而双括号 `[[ 'b' > 'a' ]]` 的尖括号是字符串比较运算符，返回真且目录里不会多出名为比较目标的新文件。

第三组回到数组与 `-v` 的进阶坑点。`set_u_array_guard_and_unbraced_index=true` 先在一个 `set -u` 子 shell 里用 `if [[ -v 'args[1]' ]]` 守卫数组第 1 位（数组里只有第 0 位）：守卫判断为假走 fallback 分支，子 shell 退出码为 0 且 stderr 零字节；紧接着对照未加守卫的 `( set -u; args=('only0'); [[ -n ${args[1]} ]] )`，子 shell 因未绑定数组元素报错退出非零且 stderr 非空。同项末尾验证了不带花括号的展开陷阱：对数组 `('only0')` 写 `$b[1]`，Bash 实际展开成第 0 个元素的值 `only0` 紧跟字面字符 `[1]`，断言它精确等于 `'only0[1]'` 通过——这解释了为什么无数 Bash 脚本在拼接带下标的变量时输出里莫名多出方括号字符。

第四组补齐身份比较与字典序细节。`ef_symmetry_hardlink_and_dir_exclusion=true` 确认 `-ef` 具有对称性（硬链接对原文件与原文件对硬链接结果一致），硬链接指向普通文件所以 `-f` 为真、`-d` 为假、`-s` 为真，而普通文件与目录之间 `-ef` 为假、目录与自身 `-ef` 为真；`hardlink_file_flags_and_dot_dir=true` 再次确认硬链接文件上 `-e`、`-f`、`-s` 全真而 `-d` 为假，同时目录下的 `.` 和 `./.` 满足 `-d` 与 `-e`。`whitespace_tab_n_z_and_unset_v=true` 则提醒 `-n` 和 `-z` 只数字符数不剔除空白：三个空格的字符串和用 `$'\t'` 表示的制表符字符串都满足 `-n` 为真、`-z` 为假，因此「全是空格」在 Bash 眼里是非空字符串，要做非空白检查得先剥离空白或匹配模式。

最后一项 `c_locale_prefix_and_ascii_lt_order=true` 把 C locale 下的字典序边界补齐：当 `'ab'` 是 `'abc'` 的前缀且较短时，`'ab' < 'abc'` 为真、反过来为假；大写字母排在小写字母前面（`'A' < 'a'` 与 `'Z' < 'a'` 同为真，因为 Z 的 ASCII 码 90 小于 a 的 97）；数字字符串 `'10' < '9'` 按首字符字典序为真，而整数 `10 -lt 9` 为假、`9 -lt 10` 为真——再次印证涉及数字必须走 `-lt` 系列整数运算符。

## 注意事项与适用边界

- 读脚本退出码时牢记 Bash 反直觉约定：退出码 0 代表测试成立（真），非 0 代表不成立或出错（假/错）。用命令替换捕获 rc 数字打印调试时，0 是真而 1 是假，写日志或断言布尔前先把这层关系转换清楚，别直接把 0 当假。
- Windows 的 MSYS 或 Cygwin 文件系统行为与原生 Linux 有差异：本文已在本机 NTFS 实测硬链接创建成功且两版 Bash 一致，若换到网络共享盘应先确认硬链接命令退出码为 0 再断言 -ef。
- 本机测试刻意不依赖 `-r`、`-w` 权限位或 `-L` 符号链接结果：Windows ACL 映射与开发者模式/管理员权限会影响这些测试的返回值，跨机器写可复现断言时优先用不依赖权限模型的 -e、-f、-d、-s 与内容/时间比较。
- 在命令替换或子 shell 里测试带空格的字符串与含方括号的数组下标时，统一加双引号保护值、给 -v 的下标参数加单引号；并避免在 if 条件外直接裸跑预期会失败的测试命令后还开 `set -e`，否则脚本会在收集结果前提前退出。

