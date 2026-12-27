---
title: Bash nocasematch 与 nocaseglob 作用域边界实测
slug: bash-nocasematch-nocaseglob-case-glob-regex
summary: nocasematch 也影响正则匹配，nocaseglob 只管路径展开且两者对字符类规则不同。
category: terminal-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-09-12'
publishedAt: '2026-09-12'
tags:
- bash
- shopt
- glob
- regex
---

Bash 的 `nocasematch` 与 `nocaseglob` 两个 `shopt` 开关名字像是一对大小写忽略总闸，但它们各自控制的匹配子系统完全不同，而且在 `nocasematch` 内部还存在方括号范围与 POSIX 字符类响应不一致的边界。

在 runner 使用的 Bash 5.3.20 与 Git Bash 5.2.26 上，本文的断言矩阵均逐字节复现一致。最常被忽略的一点是一旦开启 `nocasematch`，受影响的不只是 `case` 语句和 `[[` 里的双等号或不等号比较，还包括 =~ 正则匹配运算：许多为 `case` 忽略大小写而打开这个开关的脚本，不知不觉把后面本要区分大小写的正则校验也一起放宽了。

另一个精妙的分叉出现在方括号写法上：同样是 glob 风格的方括号，`[a-z]` 范围模式在 `nocasematch` 下能匹配大写字母，而 `[[:lower:]]` 这样的 POSIX 字符类在双中括号 == 和 `case` 模式里仍然只匹配小写；可同样是 `[[:lower:]]`，放到 =~ 正则上下文里却又能在 `nocasematch` 下匹配大写。`nocaseglob` 做文件名展开时也遵循「范围括号折叠、POSIX 字符类不折叠」的对应规律。

路径展开还与 `dotglob`、`nullglob` 保持正交：只开 `nocasematch` 不会让 `*.txt` 匹配大写扩展名文件，`nocaseglob` 也不会顺带匹配点开头的隐藏文件或改变无匹配时的字面回退规则。本文所有开关切换和目录切换都放在子 shell 中执行，配合临时目录清理给出跨 Bash 版本稳定的可复现测试模板。

## 操作与核心参数

下面核心脚本在临时目录创建大小写混合文件与点文件，并在子 shell 中逐项测试默认比较、开启 `nocasematch` 后的等值与正则返回码、范围括号与 POSIX 字符类在条件和正则两种上下文的分叉结果，以及只开 `nocasematch`、再开 `nocaseglob`、叠加 `dotglob` 三种文件展开输出。运行后会输出 9 行固定标签结果，两个 Bash 版本打印内容完全一致。

```bash
#!/usr/bin/env bash
tdir=$(mktemp -d) || exit 1
trap 'rm -rf "$tdir"' EXIT
touch "$tdir/ReadMe.TXT" "$tdir/readme2.txt" "$tdir/.hidden.txt" || exit 1

dft_eq=$( ( shopt -u nocasematch; [[ 'AbC' == 'abc' ]]; printf '%s' $? ) )
ncm_eq=$( ( shopt -s nocasematch; [[ 'AbC' == 'abc' ]]; printf '%s' $? ) )
ncm_re=$( ( shopt -s nocasematch; [[ 'AbC' =~ ^abc$ ]]; printf '%s' $? ) )
ncm_range=$( ( shopt -s nocasematch; [[ 'XYZ' == [a-z][a-z][a-z] ]]; printf '%s' $? ) )
ncm_class=$( ( shopt -s nocasematch; [[ 'ABC' == [[:lower:]][[:lower:]][[:lower:]] ]]; printf '%s' $? ) )
ncm_re_class=$( ( shopt -s nocasematch; [[ 'ABC' =~ ^[[:lower:]]+$ ]]; printf '%s' $? ) )
g_ncm=$( ( cd "$tdir" || exit 1; shopt -s nocasematch nullglob; shopt -u nocaseglob; printf '%s\n' *.txt | LC_ALL=C sort | tr '\n' ',' ) )
g_ncm=${g_ncm%,}
g_ncg=$( ( cd "$tdir" || exit 1; shopt -s nocaseglob nullglob; shopt -u dotglob; printf '%s\n' *.txt | LC_ALL=C sort | tr '\n' ',' ) )
g_ncg=${g_ncg%,}
n_dot=$( ( cd "$tdir" || exit 1; shopt -s nocaseglob nullglob dotglob; a=( *.txt ); printf '%s' ${#a[@]} ) )

printf 'default_eq_rc=%s\n' "$dft_eq"
printf 'ncm_eq_rc=%s\n' "$ncm_eq"
printf 'ncm_regex_rc=%s\n' "$ncm_re"
printf 'ncm_range_rc=%s\n' "$ncm_range"
printf 'ncm_lower_class_rc=%s\n' "$ncm_class"
printf 'ncm_regex_lower_class_rc=%s\n' "$ncm_re_class"
printf 'ncm_only_glob=%s\n' "$g_ncm"
printf 'ncg_glob=%s\n' "$g_ncg"
printf 'ncg_dotglob_count=%s\n' "$n_dot"
```

| 本机实测行为与适用边界 | 基本语义 | 本机实测行为与适用边界 |
|---|---|---|
| `shopt` 开关与 `-q` 状态查询 | 用 `-s` 开启、`-u` 关闭、`-q` 静默查询指定 `shopt` 选项 | 实测 `-q` 在开启时返回码为 0、关闭时为 1；在圆括号子 shell 内修改不会泄漏到外层 |
| `nocasematch` 条件与分支匹配专用开关 | 影响 `[[` 模式比较、不等号比较与 `case` 模式分支匹配 | 同时让正则匹配运算符也忽略大小写，但不改变参数展开模式和关联数组下标查找 |
| `nocaseglob` 路径名展开专用开关 | 让包含通配元字符的文件名展开模式忽略大小写匹配 | 与 `nocasematch` 完全独立：开启它不会打开条件比较忽略大小写，也不会展开纯字面词 |
| `[a-z]` 方括号范围模式的大小写折叠规则 | glob 风格的字母范围括号，用于条件比较、case 模式或文件展开 | 开启 `nocasematch` 后大写 XYZ 能匹配它；开启 `nocaseglob` 后文件名范围展开同样折叠大小写 |
| `[[:lower:]]` POSIX 字符类 | 显式指定小写字符分类的 POSIX 类括号语法 | 在 glob 条件与文件名展开上下文中不响应大小写折叠，但在 `nocasematch` 正则上下文中能匹配大写 |
| 正则匹配运算符右侧正则变量的双引号展开与匹配规则 | 正则存入变量后，不加引号按正则展开、加双引号按字面串处理 | 开启 `nocasematch` 时未加引号变量正则可忽略大小写匹配，加了引号后输入与模式字面不同导致失败 |
| `nullglob` 与 `dotglob` 正交组合 | 前者控制无匹配时是否保留字面模式，后者控制点文件可见性 | 与 `nocaseglob` 正交叠加：开点文件开关后 `*.txt` 匹配计数从 2 变 3，无匹配计数在 0 与 1 间切换 |
| 圆括号子 shell 对选项与目录切换的隔离机制 | 用 `( ... )` 包裹开关与目录切换命令形成独立执行环境 | 子 shell 内开启两个选项后外层查询仍返回关闭码 1，配合临时目录与 EXIT trap 清理不留锁 |

## 跨平台文件校验脚本中的大小写匹配策略

设想你在维护一套同时跑在 Linux CI 和 Windows Git Bash 上的 Shell 校验脚本，需要按用户传入的分支名或环境标签做白名单检查，并在工作目录里收集以 `.txt` 结尾的报告文件。真实输入里环境标签有 `prod`、`PROD`、`Prod` 几种写法，磁盘上的报告文件也混有 `ReadMe.TXT` 和 `readme2.txt`。开发者最常见的做法是图省事在脚本开头全局执行 `shopt -s nocasematch`，觉得这样既能让 `case` 忽略大小写又不会带来副作用；结果脚本后半段用来校验固定格式标识符的正则匹配 [[ $token =~ ^[a-z]+$ ]] 也跟着放行了全大写非法令牌，直到线上数据混入才被发现。更麻烦的是，有人接着用 `${token#prefix}` 想剥离大小写混合前缀，发现根本没剥掉，以为 `nocasematch` 失效了，实际上参数展开根本不在它的管辖范围内。

正确的工程做法是把匹配需求拆成三类并分别选用工具，而不是指望一个开关包打天下。第一类是「条件分支忽略大小写」：只在需要的 `case` 或 [[ == ]] 代码块外层包一个子 shell，在子 shell 里开启 `nocasematch`，代码块结束立即恢复外层原状，同时明确这里面的正则匹配也会一并忽略大小写，若混有严格大小写校验就放进另一个未开启该开关的子 shell。第二类是「文件路径模式忽略大小写」：只在收集文件的子 shell 里开启 `nocaseglob`，不要为了文件名匹配去开 `nocasematch`——本机实测开启 `nocasematch` 对 `*.txt` 的磁盘匹配结果没有任何影响。第三类是「含用户输入的正则或模式变量」：把正则存入变量后传给 =~ 时绝不要给变量加双引号，否则会被当成普通字符串做字面相等比较，即便开了 `nocasematch` 也匹配不上。

当模式里出现方括号时，建议团队统一写成显式包含大小写的范围或列表形式（例如字母范围同时列出小写与大写区间），尤其是在使用 `[[:lower:]]` 这类 POSIX 字符类的地方。本机实测已经证明：POSIX 小写字符类在 glob 上下文里即使开了 `nocasematch` 或 `nocaseglob` 依然坚持匹配小写字符，而范围括号 `[a-z]` 却会被折叠成大写也能匹配——如果团队成员凭对 `[a-z]` 的经验去推断 `[[:lower:]]`，就会写出在测试里漏掉大写输入的模式。收集文件时还要把三个需求分开声明：是否需要扩展名忽略大小写由 `nocaseglob` 决定，是否包含点开头的隐藏报告由 `dotglob` 决定，目录里一个都没匹配到时希望循环空转还是拿到字面模式字符串由 `nullglob` 决定。把这三者与 `sort` 排序后的固定文件名列表一起放进子 shell 断言，就能在 Cygwin 系 Bash 5.3 与 MSYS 系 Git Bash 5.2 上得到逐字节一致的结果。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
join_sorted() {
  local arr=("$@") i j tmp
  local LC_ALL=C
  for ((i = 0; i < ${#arr[@]}; i++)); do
    for ((j = i + 1; j < ${#arr[@]}; j++)); do
      if [[ "${arr[j]}" < "${arr[i]}" ]]; then
        tmp=${arr[i]}; arr[i]=${arr[j]}; arr[j]=$tmp
      fi
    done
  done
  local IFS=,
  printf '%s' "${arr[*]}"
}

tdir=$(mktemp -d) || exit 1
trap 'rm -rf "$tdir"' EXIT
touch "$tdir/ReadMe.TXT" "$tdir/readme2.txt" "$tdir/.hidden.txt" || exit 1

if (
  shopt -u nocasematch nocaseglob
  [[ 'AbC' == 'abc' ]]; r_eq=$?
  [[ 'AbC' != 'abc' ]]; r_ne=$?
  m=no; case 'AbC' in abc) m=yes ;; esac
  [[ $r_eq -eq 1 && $r_ne -eq 0 && $m == no ]]
); then c1=1; else c1=0; fi

if (
  shopt -u nocasematch
  [[ 'AbC' =~ ^abc$ ]]; r1=$?
  [[ 'abc' =~ ^abc$ ]]; r2=$?
  [[ $r1 -eq 1 && $r2 -eq 0 ]]
); then c2=1; else c2=0; fi

if (
  shopt -s nocasematch
  [[ 'AbC' == 'abc' ]]; r1=$?
  [[ 'AbC' != 'abc' ]]; r2=$?
  [[ 'AbC' == a*c ]]; r3=$?
  [[ $r1 -eq 0 && $r2 -eq 1 && $r3 -eq 0 ]]
); then c3=1; else c3=0; fi

if (
  shopt -s nocasematch
  m1=no; case 'AbC' in abc) m1=yes ;; esac
  m2=no; case 'AbC' in a?c) m2=yes ;; esac
  [[ $m1 == yes && $m2 == yes ]]
); then c4=1; else c4=0; fi

if (
  shopt -s nocasematch
  [[ 'AbC' =~ ^abc$ ]]; r1=$?
  [[ 'ABC123' =~ ^abc[0-9]+$ ]]; r2=$?
  shopt -u nocasematch
  [[ 'AbC' =~ ^abc$ ]]; r3=$?
  [[ $r1 -eq 0 && $r2 -eq 0 && $r3 -eq 1 ]]
); then c5=1; else c5=0; fi

if (
  cd "$tdir" || exit 1
  shopt -s nocasematch nullglob
  shopt -u nocaseglob dotglob
  arr=( *.txt )
  [[ ${#arr[@]} -eq 1 && ${arr[0]} == 'readme2.txt' ]]
); then c6=1; else c6=0; fi

if (
  cd "$tdir" || exit 1
  shopt -s nocaseglob nullglob
  shopt -u nocasematch dotglob
  shopt -q nocasematch; q_rc=$?
  arr=( *.txt )
  s=$(join_sorted "${arr[@]}")
  [[ $q_rc -eq 1 && ${#arr[@]} -eq 2 && $s == 'ReadMe.TXT,readme2.txt' ]]
); then c7=1; else c7=0; fi

if (
  cd "$tdir" || exit 1
  shopt -s nullglob nocaseglob
  shopt -u dotglob
  a1=( *.txt )
  shopt -s dotglob
  a2=( *.txt )
  s2=$(join_sorted "${a2[@]}")
  shopt -u dotglob
  shopt -s nullglob; set -- *.zz; n_on=$#
  shopt -u nullglob; set -- *.zz; n_off=$#; first_off=$1
  [[ ${#a1[@]} -eq 2 && ${#a2[@]} -eq 3 && $s2 == '.hidden.txt,ReadMe.TXT,readme2.txt' && $n_on -eq 0 && $n_off -eq 1 && $first_off == '*.zz' ]]
); then c8=1; else c8=0; fi

if (
  shopt -s nocasematch
  re='^abc$'
  [[ 'abc' =~ "$re" ]]; rq=$?
  [[ 'ABC' =~ $re ]]; ru_on=$?
  shopt -u nocasematch
  [[ 'ABC' =~ $re ]]; ru_off=$?
  [[ $rq -eq 1 && $ru_on -eq 0 && $ru_off -eq 1 ]]
); then c9=1; else c9=0; fi

if (
  shopt -q nocasematch; q1=$?
  shopt -q nocaseglob; q2=$?
  ( shopt -s nocasematch nocaseglob && shopt -q nocasematch && shopt -q nocaseglob ); s_rc=$?
  shopt -q nocasematch; q3=$?
  shopt -q nocaseglob; q4=$?
  [[ $q1 -eq 1 && $q2 -eq 1 && $s_rc -eq 0 && $q3 -eq 1 && $q4 -eq 1 ]]
); then c10=1; else c10=0; fi

keys=(default_eq_ne_case_sensitive_ok default_regex_case_sensitive_ok ncm_eq_ne_and_glob_pattern_ok ncm_case_statement_ok ncm_regex_toggle_scope_ok ncm_alone_glob_stays_sensitive_ok ncg_glob_independent_of_ncm_ok dotglob_nullglob_orthogonal_ok quoted_regex_var_literal_ok shopt_subshell_isolation_ok)
vals=("$c1" "$c2" "$c3" "$c4" "$c5" "$c6" "$c7" "$c8" "$c9" "$c10")
for v in "${vals[@]}"; do
  if [[ $v != 1 ]]; then
    printf 'FAILED values: %s\n' "${vals[*]}"
    exit 1
  fi
done
for i in "${!keys[@]}"; do
  printf '%s=true\n' "${keys[$i]}"
done
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
default_eq_ne_case_sensitive_ok=true
default_regex_case_sensitive_ok=true
ncm_eq_ne_and_glob_pattern_ok=true
ncm_case_statement_ok=true
ncm_regex_toggle_scope_ok=true
ncm_alone_glob_stays_sensitive_ok=true
ncg_glob_independent_of_ncm_ok=true
dotglob_nullglob_orthogonal_ok=true
quoted_regex_var_literal_ok=true
shopt_subshell_isolation_ok=true
```

![Bash nocasematch 与 nocaseglob 作用域边界实测 终端实测输出截图](/images/bash-nocasematch-nocaseglob-case-glob-regex-output.png)

基础脚本前两项先确认默认状态下的大小写敏感性，为后续对照建立基准。`default_eq_ne_case_sensitive_ok=true` 在两个开关都关闭的子 shell 中检查三样东西：`[[` 里输入 `AbC` 与模式 `abc` 做双等号比较返回码为 1（不相等），用不等号比较返回码为 0（确实不等），同时 `case` 语句用分支 `abc` 匹配字符串 `AbC` 落入默认分支标记为 no，证明模式匹配默认区分大小写。`default_regex_case_sensitive_ok=true` 单独核对正则运算：同一字符串 `AbC` 匹配正则 `^abc$` 返回 1，而全小写 `abc` 匹配同一正则返回 0，说明正则通道默认同理区分大小写。随后 `ncm_eq_ne_and_glob_pattern_ok=true` 与 `ncm_case_statement_ok=true` 打开 `nocasematch` 验证条件与分支侧的变化：双等号比较 `AbC` 对 `abc` 变为返回 0、不等号变为返回 1，未加引号的 glob 模式 `a*c` 也能匹配 `AbC`；`case` 分支中精确字面模式 `abc` 与含单字符通配符的 `a?c` 都能成功匹配 `AbC`。

第五项 `ncm_regex_toggle_scope_ok=true` 是整篇最有安全价值的基础结论之一。在开启 `nocasematch` 的子 shell 里，`AbC` 匹配 `^abc$` 返回码变为 0，混合大写数字串 `ABC123` 匹配含字符类的正则 `^abc[0-9]+$` 同样返回 0；紧接着在同一子 shell 内用 `shopt -u` 关闭该开关后，再把 `AbC` 拿去匹配 `^abc$` 立刻恢复为返回码 1。这直接证明 =~ 正则引擎编译时确实响应了 `nocasematch` 状态，而不是只由 `case` 语法读取它。第六、第七项转向文件名展开与条件匹配的隔离：`ncm_alone_glob_stays_sensitive_ok=true` 在临时目录放入 `ReadMe.TXT`、`readme2.txt` 与隐藏文件后只开 `nocasematch` 和 `nullglob`（关闭 `nocaseglob` 与 `dotglob`），展开 `*.txt` 数组长度精确为 1 且唯一元素是小写扩展名的 `readme2.txt`，同时确认 `nocaseglob` 查询状态为关闭；`ncg_glob_independent_of_ncm_ok=true` 反过来只开 `nocaseglob` 和 `nullglob`（显式关闭 `nocasematch`），排序后的 `*.txt` 结果精确为 `ReadMe.TXT,readme2.txt` 两项，而 `shopt -q nocasematch` 返回码仍为 1。两个开关各自独立生效，互不附带激活对方。

第八项 `dotglob_nullglob_orthogonal_ok=true` 把隐藏文件与空匹配规则放到同一测试里验证正交性。脚本先开 `nullglob nocaseglob` 并关 `dotglob`，`*.txt` 匹配到 2 个文件（点文件被排除）；再打开 `dotglob` 后匹配数变成 3，排序拼接结果精确为 `.hidden.txt,ReadMe.TXT,readme2.txt`；最后保持目录不变对不存在的后缀模式 `*.zz` 做位置参数展开：开启 `nullglob` 时位置参数个数为 0，关闭 `nullglob` 时个数变为 1 且第一个参数原样是字面字符串 `*.zz`。这三个数字关系清晰展示了大小写折叠、隐藏文件包含、空匹配消除各自只由对应开关决定。

最后两项处理变量引号与执行环境隔离。`quoted_regex_var_literal_ok=true` 把正则文本 `^abc$` 存入变量 `re`：在 `nocasematch` 开启时，把变量放进双引号里执行匹配返回码为 1（因为双引号让右侧按字面字符串处理，输入 `abc` 不等于字面串 `^abc$`），而不加引号展开正则变量去匹配大写 `ABC` 返回码为 0，随后关闭 `nocasematch` 再测同一未加引号表达式返回码恢复为 1。`shopt_subshell_isolation_ok=true` 在最外层先查询两个开关确认默认关闭（返回码均为 1），再嵌套子 shell 开启两者并用 `shopt -q` 确认内部均已开启（子命令链返回 0），退出子 shell 后外层再次执行 `shopt -q` 两个返回码依然都是 1。所有检查在子命令替换中算出 0 或 1 标记，外层汇总要求 10 个标记全为 1 才打印 10 行 `=true`，且 `cd` 全部发生在子 shell 里，外层退出执行 `trap` 清理临时目录时不存在工作目录占用问题。

## 常见报错与排查对照

下面这张排查表覆盖了混用 `nocasematch`、`nocaseglob`、正则变量与 glob 开关时最常见的八类误判。建议排查时先打印对应子 shell 内 `shopt -q` 的实际返回码，再分清当前写的是条件模式匹配、正则匹配还是路径名展开。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 开了 `nocasematch` 后 `*.txt` 仍匹配不到大写扩展名 | `nocasematch` 只管 `case` 与 `[[` 条件匹配，不参与路径名展开 | 需要文件名忽略大小写时在子 shell 内显式开启 `nocaseglob` |
| 开启 `nocasematch` 后正则格式校验意外放行大写输入 | =~ 正则匹配同样受 `nocasematch` 影响而忽略大小写 | 严格校验代码块放在关闭 `nocasematch` 的子 shell 或独立函数作用域中执行 |
| 正则变量已赋值且开关已开但 =~ 返回 1 | 变量在右侧被双引号包住，按字面字符串匹配而非正则模式匹配 | 去掉变量两侧双引号让正则展开，并确认正则本身语法正确 |
| `[[:lower:]]` 在 `nocasematch` 下匹配大写失败 | glob 模式里的 POSIX 字符类按字符自身分类判定，不被该开关折叠 | 改用能折叠的范围括号，或显式写出大小写组合模式 |
| `[a-z]` 在 `nocaseglob` 下匹配大写但字符类不匹配 | 与条件侧同构：范围括号折叠大小写而 POSIX 字符类检查实际大小写 | 文件展开需要忽略大小写时用范围括号，避免混用 `[[:upper:]]` 预期折叠 |
| 无通配符的字面文件名小写查询没被替换成大写文件名 | 不含 `*`、`?`、方括号的纯字面词本来就不进入路径展开流程 | 先用通配模式列出磁盘真实文件名，或按目标平台文件系统规则直接处理 |
| 开启 `nocaseglob` 后隐藏文件或空目录结果不符预期 | `dotglob` 控制点文件、`nullglob` 控制无匹配保留字面词，两者独立 | 按需同时声明对应开关并用数组长度断言预期计数 |
| 测试脚本执行后外层 shell 的匹配行为被改变 | `shopt` 修改默认作用于当前 shell 全局选项表 | 把全部 `shopt` 与 `cd` 放进圆括号子 shell，并用 trap 清理临时目录 |

## 深挖范围括号分叉与非 glob 上下文边界

进阶脚本回答更深一层的边界：`nocasematch` 与 `nocaseglob` 为何在 `[a-z]` 和 `[[:lower:]]` 上分裂，正则字符类为何能匹配大写，参数展开与关联数组下标是否受影响，以及纯字面词与不同元字符是否触发文件展开。测试均在子 shell 与临时目录中完成并核对排序结果。

```bash
join_sorted() {
  local arr=("$@") i j tmp
  local LC_ALL=C
  for ((i = 0; i < ${#arr[@]}; i++)); do
    for ((j = i + 1; j < ${#arr[@]}; j++)); do
      if [[ "${arr[j]}" < "${arr[i]}" ]]; then
        tmp=${arr[i]}; arr[i]=${arr[j]}; arr[j]=$tmp
      fi
    done
  done
  local IFS=,
  printf '%s' "${arr[*]}"
}

tdir=$(mktemp -d) || exit 1
trap 'rm -rf "$tdir"' EXIT
touch "$tdir/ReadMe.TXT" "$tdir/readme2.txt" "$tdir/UPPER.TXT" "$tdir/.hidden.txt" "$tdir/Alpha.md" "$tdir/BETA.md" || exit 1

if (
  shopt -s nocasematch
  [[ 'XYZ' == [a-z][a-z][a-z] ]]; on_rc=$?
  shopt -u nocasematch
  [[ 'XYZ' == [a-z][a-z][a-z] ]]; off_rc=$?
  [[ $on_rc -eq 0 && $off_rc -eq 1 ]]
); then c1=1; else c1=0; fi

if (
  shopt -s nocasematch
  [[ 'ABC' == [[:lower:]][[:lower:]][[:lower:]] ]]; g_up=$?
  [[ 'abc' == [[:lower:]][[:lower:]][[:lower:]] ]]; g_lo=$?
  m1=no; case 'ABC' in [[:lower:]][[:lower:]][[:lower:]]) m1=yes ;; esac
  m2=no; case 'XYZ' in [a-z][a-z][a-z]) m2=yes ;; esac
  [[ $g_up -eq 1 && $g_lo -eq 0 && $m1 == no && $m2 == yes ]]
); then c2=1; else c2=0; fi

if (
  shopt -s nocasematch
  [[ 'ABC' =~ ^[[:lower:]]+$ ]]; re_cls_on=$?
  [[ 'ABC' =~ ^[a-z]+$ ]]; re_rng_on=$?
  shopt -u nocasematch
  [[ 'ABC' =~ ^[[:lower:]]+$ ]]; re_cls_off=$?
  [[ $re_cls_on -eq 0 && $re_rng_on -eq 0 && $re_cls_off -eq 1 ]]
); then c3=1; else c3=0; fi

if (
  shopt -s nocasematch
  v='AbCdE'
  [[ ${v#a} == 'AbCdE' && ${v#A} == 'bCdE' && ${v%e} == 'AbCdE' && ${v/b/X} == 'AXCdE' ]]
); then c4=1; else c4=0; fi

if (
  shopt -s nocasematch
  declare -A m=( [Key]=1 )
  [[ -v 'm[key]' ]]; r_low=$?
  [[ -v 'm[Key]' ]]; r_exact=$?
  [[ $r_low -eq 1 && $r_exact -eq 0 && ${m[Key]} -eq 1 ]]
); then c5=1; else c5=0; fi

if (
  cd "$tdir" || exit 1
  shopt -s nocaseglob nullglob
  shopt -u dotglob nocasematch
  a_up=( [[:upper:]]*.txt )
  a_lo=( [[:lower:]]*.txt )
  s_up=$(join_sorted "${a_up[@]}")
  s_lo=$(join_sorted "${a_lo[@]}")
  [[ ${#a_up[@]} -eq 2 && $s_up == 'ReadMe.TXT,UPPER.TXT' && ${#a_lo[@]} -eq 1 && $s_lo == 'readme2.txt' ]]
); then c6=1; else c6=0; fi

if (
  cd "$tdir" || exit 1
  shopt -s nocaseglob nullglob
  shopt -u dotglob
  arr=( [a-z]*.md )
  s=$(join_sorted "${arr[@]}")
  [[ ${#arr[@]} -eq 2 && $s == 'Alpha.md,BETA.md' ]]
); then c7=1; else c7=0; fi

if (
  cd "$tdir" || exit 1
  shopt -s nocaseglob
  lit1=$(printf '%s' upper.txt)
  lit2=$(printf '%s' ReadMe.TXT)
  lit3=$(printf '%s' '*.txt')
  [[ $lit1 == 'upper.txt' && $lit2 == 'ReadMe.TXT' && $lit3 == '*.txt' ]]
); then c8=1; else c8=0; fi

if (
  shopt -s nocasematch
  pat='[a-z]*'
  [[ 'ABC' == $pat ]]; unq_on=$?
  [[ 'ABC' == "$pat" ]]; q_on=$?
  shopt -u nocasematch
  [[ 'ABC' == $pat ]]; unq_off=$?
  [[ $unq_on -eq 0 && $q_on -eq 1 && $unq_off -eq 1 ]]
); then c9=1; else c9=0; fi

if (
  cd "$tdir" || exit 1
  shopt -s nocaseglob nullglob
  shopt -u dotglob
  q_arr=( ?eadme.txt )
  b_arr=( [r]eadme.txt )
  [[ ${#q_arr[@]} -eq 1 && ${q_arr[0]} == 'ReadMe.TXT' && ${#b_arr[@]} -eq 1 && ${b_arr[0]} == 'ReadMe.TXT' ]]
); then c10=1; else c10=0; fi

keys=(glob_range_az_folds_under_ncm_ok glob_lower_class_strict_in_eq_and_case_ok regex_lower_class_folds_under_ncm_ok parameter_expansion_ignores_ncm_ok assoc_subscript_ignores_ncm_ok ncg_posix_classes_not_folded_ok ncg_range_bracket_folds_ok literal_words_skip_glob_expansion_ok var_glob_pattern_quote_effect_ok qmark_and_bracket_trigger_folded_glob_ok)
vals=("$c1" "$c2" "$c3" "$c4" "$c5" "$c6" "$c7" "$c8" "$c9" "$c10")
for v in "${vals[@]}"; do
  if [[ $v != 1 ]]; then
    printf 'FAILED values: %s\n' "${vals[*]}"
    exit 1
  fi
done
for i in "${!keys[@]}"; do
  printf '%s=true\n' "${keys[$i]}"
done
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
glob_range_az_folds_under_ncm_ok=true
glob_lower_class_strict_in_eq_and_case_ok=true
regex_lower_class_folds_under_ncm_ok=true
parameter_expansion_ignores_ncm_ok=true
assoc_subscript_ignores_ncm_ok=true
ncg_posix_classes_not_folded_ok=true
ncg_range_bracket_folds_ok=true
literal_words_skip_glob_expansion_ok=true
var_glob_pattern_quote_effect_ok=true
qmark_and_bracket_trigger_folded_glob_ok=true
```

前三项把「范围括号与 POSIX 字符类分叉」矩阵补齐到三个上下文。`glob_range_az_folds_under_ncm_ok=true` 验证在 `nocasematch` 开启时，三个字符的 `[a-z]` 重复范围模式能匹配全大写 `XYZ`（返回码 0），而关闭 `nocasematch` 后同一模式对 `XYZ` 返回 1。`glob_lower_class_strict_in_eq_and_case_ok=true` 检查同一开关下的 POSIX 小写类：双中括号双等号比较里大写 `ABC` 匹配 `[[:lower:]]` 三连模式返回 1（不匹配），小写 `abc` 匹配则返回 0；`case` 语句也呈现完全一致的分叉——大写 `ABC` 不能进入小写类分支（标记为 no），而大写 `XYZ` 能进入 `[a-z]` 范围分支（标记为 yes）。`regex_lower_class_folds_under_ncm_ok=true` 展示正则侧截然不同的结果：开启 `nocasematch` 后，`ABC` 用 =~ 匹配正则 `^[[:lower:]]+$` 返回 0，匹配范围正则 `^[a-z]+$` 也返回 0，关闭开关后小写类正则返回 1。原因是条件与 case 中的 glob 匹配由 Bash 自己的模式匹配逻辑处理，而 =~ 交给正则引擎（带忽略大小写编译标志），两者对字符类解释路径不同，最终以实测矩阵为准。

第四、第五项明确标出 `nocasematch` 管不到的两块区域。`parameter_expansion_ignores_ncm_ok=true` 在 `nocasematch` 开启时对字符串 `AbCdE` 执行四种参数展开：模式为小写 `a` 的前缀移除 `${v#a}` 结果原样是 `AbCdE`（大写首字母 `A` 没有被剥掉），模式为大写 `A` 的前缀移除 `${v#A}` 正常得到 `bCdE`，模式为小写 `e` 的后缀移除 `${v%e}` 原样保留 `AbCdE`（末尾大写 `E` 也没被剥掉），而 `${v/b/X}` 把串里第二个字符小写 `b` 替换为 `X` 得到 `AXCdE`。前缀与后缀两组反向大小写证据直接证明参数展开模式匹配不读取 `nocasematch`。`assoc_subscript_ignores_ncm_ok=true` 声明关联数组键 `Key` 值为 1，在 `nocasematch` 开启下用双中括号 `-v` 测试存在性：查询小写子键 `m[key]` 返回 1（不存在），查询精确大小写子键 `m[Key]` 返回 0（存在）且取值等于 1，说明关联数组键查找同样保持大小写敏感。

第六到第八项刻画 `nocaseglob` 在路径展开中的精确边界。`ncg_posix_classes_not_folded_ok=true` 在含有 `ReadMe.TXT`、`UPPER.TXT` 和 `readme2.txt` 的临时目录里开启 `nocaseglob` 和 `nullglob`（关闭 `dotglob` 与 `nocasematch`）：用 `[[:upper:]]*.txt` 展开排序后精确得到 `ReadMe.TXT,UPPER.TXT` 两项（只匹配大写字母开头文件），用 `[[:lower:]]*.txt` 展开只得到 `readme2.txt` 一项——POSIX 大小写类在文件名展开中同样不被折叠。`ncg_range_bracket_folds_ok=true` 对照测试 `[a-z]*.md`：目录里文件是 `Alpha.md` 与全大写主干的 `BETA.md`，开启 `nocaseglob` 后两个文件都被匹配进来，排序结果精确为 `Alpha.md,BETA.md`，再次印证范围括号折叠而字符类不折叠。`literal_words_skip_glob_expansion_ok=true` 则检查了 shell 展开顺序：即使磁盘上存在 `UPPER.TXT` 且已开 `nocaseglob`，对不带任何通配元字符的单词 `upper.txt` 执行输出仍原样得到 `upper.txt`，已存在的精确大小写词 `ReadMe.TXT` 原样保留，双引号包住的 `*.txt` 同样原样保留字面星号——`nocaseglob` 只是改变「发生路径展开时如何匹配」，不会让不含元字符的普通字符串变成通配模式。

最后两项从变量模式与元字符触发两个角度收束。`var_glob_pattern_quote_effect_ok=true` 把 glob 模式 `[a-z]*` 存入变量 `pat`：开启 `nocasematch` 时未加引号展开该变量去做双中括号模式匹配，`ABC` 匹配成功（返回码 0）；给变量加上双引号后变成字面串比较，返回码为 1；关闭 `nocasematch` 后未加引号展开 `[a-z]*` 匹配大写 `ABC` 也恢复返回码 1。这与前面正则变量的引号规则形成对照：未加引号变量在右侧按各自语法（模式或正则）展开，加双引号则统一退化成字面文本。`qmark_and_bracket_trigger_folded_glob_ok=true` 测试了两种真正含元字符的文件模式：在 `nocaseglob` 与 `nullglob` 开启时，`?eadme.txt` 只匹配到长度相符的 `ReadMe.TXT` 一项（`readme2.txt` 因中间多一个数字字符导致长度不同而排除），`[r]eadme.txt` 单字符括号模式同样精确匹配到 `ReadMe.TXT` 一项。这验证了只要模式里存在未加引号的通配元字符就会进入路径展开，并在 `nocaseglob` 下对其中的普通字母和范围完成大小写折叠。全部进阶断言在 Bash 5.3.20 与 Git Bash 5.2.26 下结果一致。

## 注意事项与适用边界

- 本文矩阵在 Bash 5.3.20（runner 环境）与 Git Bash 5.2.26（MSYS 构建）双端逐字节复核一致；脚本只用通用语法，`shopt` 与 `cd` 都放在圆括号子 shell 内执行，避免污染外层选项。
- 方括号范围与 POSIX 字符类在大小写开关下表现不同：范围括号会折叠大小写，而 glob 上下文的 `[[:lower:]]` 保持字符分类；需要跨脚本版本稳定时可显式列出大小写区间。
- 开启 `nocasematch` 后 =~ 正则匹配也会忽略大小写，涉及令牌、哈希或大小写敏感编码格式校验时务必在关闭该开关的子 shell 中执行，避免顺带放宽安全校验。
- 隐藏文件匹配与无匹配回退由独立的选项控制：`nocaseglob` 不会自动包含点开头的文件，也不会改变无匹配时是否保留字面模式字符串，写循环前应同时确认这几个选项状态。

