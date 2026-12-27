---
title: Bash umask 查询与符号赋值谜题：为什么允许权限写法算出来是补集掩码
slug: bash-umask-octal-symbolic-mode-query
summary: 符号模式赋值写的是允许保留位，umask 内部存的是补集；查允许权限用 -S，跨脚本复现用 -p。
category: bash-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-08-30'
publishedAt: '2026-08-30'
tags:
- bash
- umask
- shell
- permissions
- git-bash
---

umask 是 Bash 内建命令，用来查看和设置当前 shell 进程创建文件时的权限屏蔽掩码，本篇用算术推导与双版本实测讲透八进制、符号模式与作用域边界。

几乎每个写 shell 脚本的人都遇到过这个瞬间：查一下当前 umask 是 0022，执行 umask -S 看到 u=rwx,g=rx,o=rx，心想权限挺合理；可当你照着权限语义写下 umask u=rw,go=r 以为会对应到常见的 0644 权限时，再敲一遍 umask 却跳出 0133 这个数字。这不是 Bash 算错了，而是「赋值的符号模式」与「内部存储的八进制掩码」方向相反：符号模式里你声明的是「允许保留哪些权限位」，而 umask 变量里存的是「要从请求权限里屏蔽掉哪些位」，两者互为按位补集。本篇在 PATH bash 5.3.20 与 Git Bash 5.2.26 两个版本上逐字节比对通过，所有数值都不依赖猜测。

查询本身也有三种容易混用的输出格式。不带任何参数的 umask 打印四位带前导零的八进制字符串，例如 0022——注意它是一个格式化的字符串，不是十进制整数 22，在 Bash 算术展开里直接拿带前导零的数字做计算还会被当成八进制解释。加上 -S 选项后打印符号允许权限 u=rwx,g=rx,o=rx，它显示的不是原始屏蔽位而是补集之后允许保留的权限集合，因此恰好能作为符号模式赋值的输入（把 u=rwx,go=rx 原样赋回去查出来的八进制仍是 0022）。加上 -p 则输出形如 umask 0022 的可重放命令行，带上了内建命令名前缀，适合直接写进初始化脚本或保存后通过 eval 恢复；实测 umask -p 只有在不带模式参数查询时才输出这行文本，和赋值模式同传时反而不打印内容。

另外几个高频细节值得单独点名。执行 umask u=rwx,go= 把组和其他的允许权限清空后，八进制变成 0077，而 -S 输出精确是 u=rwx,g=,o=——组和其他项不会被省略，而是保留等号右边为空字符串的形式。把 -S 选项和模式参数同时传给一条命令（例如 umask -S u=rw,go=r）时，Bash 会先设置掩码，紧接着立刻向 stdout 打印一行设置后的符号权限，并不像单纯赋值那样安静。本篇还会用纯 Bash 算术演示补集换算公式，验证非法模式返回码固定为 1 且失败后原掩码保持不变，并通过子 shell 实验说明为什么想让 umask 只作用于一条命令时应该包一层子 shell。

## 操作与核心参数

下面这段核心代码全程把改变 umask 的语句放在命令替换 $( ... ) 创建的子 shell 环境里执行，父 shell 的 umask 从头到尾保持原值。代码依次演示固定设为 022 后的三种查询输出（八进制 0022、符号 u=rwx,g=rx,o=rx、可重放 umask 0022），计算符号允许权限 u=rw,go=r 对应的八进制掩码 0133 与清空组和其他权限后的符号输出 u=rwx,g=,o=，用纯 Bash 八进制补集算术从 0027 算出允许权限八进制 0750，最后捕获非法八进制 0999 的返回码 1 与非空 stderr 文件，同时验证失败赋值后当前掩码仍是 0027 且父 shell umask 未变。所有会报错的命令 stderr 都重定向到临时目录文件并用 trap 清理，外层 stderr 严格为空。

```bash
set +e
export LC_ALL=C
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
base=$(umask)

q_oct=$(umask 022; umask)
q_sym=$(umask 022; umask -S)
q_p=$(umask 022; umask -p)
m_644=$(umask u=rw,go=r; umask)
m_empty_go=$(umask u=rwx,go=; umask -S)
d_s_out=$(umask 022; umask -S u=rw,go=r)
calc_750=$(umask 027; c=$(umask); printf '%04o' "$(( 8#777 - 8#${c#0} ))")
bad_out=$( { umask 0027; ( umask 0999 ) 2>"$tmp/err1"; printf '%s\n' "$?"; umask; } 2>"$tmp/bad_outer" )
exp_bad=$(printf '1\n0027')
after=$(umask)

fail=0
[ "$q_oct" = "0022" ] || fail=1
[ "$q_sym" = "u=rwx,g=rx,o=rx" ] || fail=1
[ "$q_p" = "umask 0022" ] || fail=1
[ "$m_644" = "0133" ] || fail=1
[ "$m_empty_go" = "u=rwx,g=,o=" ] || fail=1
[ "$d_s_out" = "u=rw,g=r,o=r" ] || fail=1
[ "$calc_750" = "0750" ] || fail=1
[ "$bad_out" = "$exp_bad" ] && [ -s "$tmp/err1" ] && [ ! -s "$tmp/bad_outer" ] || fail=1
[ "$after" = "$base" ] || fail=1
if [ "$fail" -ne 0 ]; then
  printf 'coreCode check failed\n' >&2
  exit 1
fi
printf 'query_octal=%s\n' "$q_oct"
printf 'query_symbolic=%s\n' "$q_sym"
printf 'query_portable=%s\n' "$q_p"
printf 'allow_rw_r_maps_octal=%s\n' "$m_644"
printf 'empty_go_symbolic=%s\n' "$m_empty_go"
printf 'dash_s_assign_stdout=%s\n' "$d_s_out"
printf 'allowed_for_0027=%s\n' "$calc_750"
printf 'bad_mode_rc=1 parent_mask_kept=0027\n'
exit 0
```

| 实测输出、返回码与边界表现 | 作用与输入语义 | 实测输出、返回码与边界表现 |
|---|---|---|
| umask 不带参数直接查询当前掩码 | 不附带任何选项或模式参数调用内建命令，直接读取当前进程的屏蔽掩码 | 输出固定四位带前导零的八进制字符串如 0022 或 0077，属于字符串而非十进制整数 |
| umask 加 -S 选项符号模式查询 | 以符号权限表达形式查看掩码过滤之后最终允许保留的权限集合内容 | 在掩码为 0022 时输出 u=rwx,g=rx,o=rx；某组允许权限为空时保留空等号右侧形式 |
| umask 加 -p 选项可重放命令输出 | 以可直接放回 shell 执行的完整命令形式打印当前掩码设置，带命令名前缀 | 在掩码为 0022 时输出 umask 0022 文本；适合存变量后用 eval 恢复，带模式赋值时不打印 |
| 直接传入八进制数字作为掩码模式 | 用八进制数字直接指定屏蔽位，输入前导零可有可无而输出固定补齐成四位 | 输入两位 07 或一位 7 查询都显示四位掩码；输入三位 777 时输出四位且符号权限全空 |
| 符号模式允许权限等号覆盖式赋值 | 在等号右边声明希望允许保留的读写执行位，由 Bash 自动换算为补集掩码 | 用户读写加组其他只读的写法得到八进制 0133；清空组和其他允许权限得到 0077 |
| 符号模式加号减号相对增减权限写法 | 使用加号与减号在当前允许权限集合上增减权限位，而不是整体覆盖重设权限 | 在基准 0022 下对用户加读写并去掉组与其他的读权限，实测得到掩码为 0066 |
| 同时传入 -S 选项与符号模式参数 | 先按给定模式设置新掩码，然后立刻把设置后的符号允许权限打印到标准输出 | 单独执行带模式的该命令只输出一行对应符号权限；随后再查八进制才输出掩码数字 |
| 非法八进制数字或非法符号类别输入 | 八进制数字位混入 8 或 9，或者符号模式的类别字母不在合法集合之内时拒绝设置 | 三组非法测试输入实测返回码全为整数 1 且错误流非空，执行失败后原有掩码保持不变 |

## 安装脚本与临时凭据文件权限控制的安全写法

考虑一个跨 Linux 服务器与 Windows Git Bash 环境维护的部署脚本，需要在运行期间生成私钥文件、临时 token 文件和普通日志文件。团队的安全规范要求：脚本自己创建的普通目录和公开产物默认维持 umask 0022（目录 755、普通文件 644），而生成私钥与 token 的那几行命令必须在更严格的掩码（例如 0077，让组和他人完全没有任何权限）下执行，绝不允许把全局 umask 改成 0077 后忘记改回去，导致后面所有产物都变成别人不可读而触发部署权限故障。

在脚本顶层直接写 umask 077 再跑私钥生成命令是最常见的反面教材——umask 是当前 shell 进程的属性，脚本后续派生的外部子进程也会继承它，一旦中间漏了恢复语句，整段后续流程的默认权限都被改写。推荐的标准写法是把敏感段包进子 shell 或命令替换分组里：例如 ( umask 0077; 执行生成私钥的命令 )，子 shell 退出时进程属性随之销毁，父脚本 umask 依然是开头的 0022。本篇 basic 与 adv 都专门在父进程断言了所有测试跑完后的 umask 与起始值字符串完全相等（after 等于 base），证明子 shell 隔离在这个语义上稳定可靠。如果需要在脚本里记录「修改前的原始掩码」，可以直接保存原始=$(umask -p) 字符串，需要恢复时在受控子 shell 内 eval 重放，比在算术里剥前导零再拼接更不容易出错。

关于新建文件最终权限的计算，一定要在文档或注释里写清「umask 只能做减法、不能做加法」这条铁律：进程打开或创建文件时内核用 程序请求的权限位 按位与上 ~umask 得到最终权限位。大多数文本编辑器或 echo 重定向创建普通文件时请求的权限是 0666（本来就不含 x 执行位），在 umask 0022 下得到 0644；编译器或安装器创建可执行程序时请求的是 0777，在 umask 0022 下屏蔽掉组和他人的写位得到 0755。这就是为什么文本文件新建出来通常不带执行位——不是因为 umask 把 x 屏蔽了，而是程序本身请求的创建模式里根本没有 x，umask 不可能给文件加上请求之外的权限。同时 umask 只影响「新建」那一刻的权限，对磁盘上已经存在的文件绝不生效，改已存在文件权限要用 chmod。

最后提醒在 Windows Git Bash / MSYS 或 Cygwin 环境做测试时的边界：本篇所有断言都针对 umask 内建自身的查询输出（0022、0077、0133、-S 与 -p 文本）和返回码，而不去断言 NTFS 磁盘上 touch 或 echo 建出来的文件 stat 权限数字。因为 MSYS2/Cygwin 要把 POSIX 权限映射到 Windows ACL 模拟层，磁盘 stat 读数还会受目录继承 ACL 影响；而内建 umask 的查询与赋值语义在 Bash 5.2.26 与 5.3.20 上是完全一致的。写跨平台测试时按本篇这样断言内建查询值最稳，到纯 Linux 服务器上再额外用 stat 验证磁盘权限与 mode 按位与 ~umask 的严格关系。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
set +e
export LC_ALL=C
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

base=$(umask)

q1=$( { umask 022; umask; } 2>"$tmp/q1" ); r1=$?
q2=$( { umask 022; umask -S; } 2>"$tmp/q2" ); r2=$?
q3=$( { umask 022; umask -p; } 2>"$tmp/q3" ); r3=$?

sym1_out=$( { umask 0022; umask u=rwx,go=rx; umask; umask -S; } 2>"$tmp/s1" ); r4=$?
sym2_out=$( { umask 022; umask u=rwx,go=; umask; umask -S; } 2>"$tmp/s2" ); r5=$?
sym3_out=$( { umask 022; umask -S u=rw,go=r; umask; } 2>"$tmp/s3" ); r6=$?
exp_0133=$(printf 'u=rw,g=r,o=r\n0133')
exp_0022_sym=$(printf '0022\nu=rwx,g=rx,o=rx')
exp_0077_sym=$(printf '0077\nu=rwx,g=,o=')

oct_calc=$( { umask 0027; c=$(umask); printf '%04o\n' "$(( 8#777 - 8#${c#0} ))"; } 2>"$tmp/calc" ); r7=$?

eval_out=$( { umask 0077; saved=$(umask -p); umask 0022; eval "$saved" 2>"$tmp/eval_inner"; umask; umask -p; } 2>"$tmp/eval_outer" ); r8=$?
exp_eval=$(printf '0077\numask 0077')

( umask 0999 ) 2>"$tmp/e1"; b1=$?
( umask 888 ) 2>"$tmp/e2"; b2=$?
( umask zzz=xxx ) 2>"$tmp/e3"; b3=$?

after=$(umask)

ok1=0; [ "$r1" -eq 0 ] && [ "$q1" = "0022" ] && [ ! -s "$tmp/q1" ] && ok1=1
ok2=0; [ "$r2" -eq 0 ] && [ "$q2" = "u=rwx,g=rx,o=rx" ] && [ ! -s "$tmp/q2" ] && ok2=1
ok3=0; [ "$r3" -eq 0 ] && [ "$q3" = "umask 0022" ] && [ ! -s "$tmp/q3" ] && ok3=1
ok4=0; [ "$r4" -eq 0 ] && [ "$sym1_out" = "$exp_0022_sym" ] && [ ! -s "$tmp/s1" ] && ok4=1
ok5=0; [ "$r5" -eq 0 ] && [ "$sym2_out" = "$exp_0077_sym" ] && [ ! -s "$tmp/s2" ] && ok5=1
ok6=0; [ "$r6" -eq 0 ] && [ "$sym3_out" = "$exp_0133" ] && [ ! -s "$tmp/s3" ] && ok6=1
ok7=0; [ "$r7" -eq 0 ] && [ "$oct_calc" = "0750" ] && [ ! -s "$tmp/calc" ] && ok7=1
ok8=0; [ "$r8" -eq 0 ] && [ "$eval_out" = "$exp_eval" ] && [ ! -s "$tmp/eval_outer" ] && [ ! -s "$tmp/eval_inner" ] && ok8=1
ok9=0; [ "$b1" -eq 1 ] && [ "$b2" -eq 1 ] && [ "$b3" -eq 1 ] && [ -s "$tmp/e1" ] && [ -s "$tmp/e2" ] && [ -s "$tmp/e3" ] && ok9=1
ok10=0; [ -n "$base" ] && [ "$after" = "$base" ] && [ ${#base} -eq 4 ] && ok10=1

fails=""
[ "$ok1" -eq 1 ] || fails="$fails query_022_octal_exact"
[ "$ok2" -eq 1 ] || fails="$fails query_022_symbolic_allowed_exact"
[ "$ok3" -eq 1 ] || fails="$fails query_022_portable_prefix_exact"
[ "$ok4" -eq 1 ] || fails="$fails symbolic_assign_rw_rx_matches_0022"
[ "$ok5" -eq 1 ] || fails="$fails symbolic_empty_go_maps_0077"
[ "$ok6" -eq 1 ] || fails="$fails dash_s_with_mode_prints_and_0133"
[ "$ok7" -eq 1 ] || fails="$fails allowed_octal_complement_0750"
[ "$ok8" -eq 1 ] || fails="$fails portable_eval_replay_restores_0077"
[ "$ok9" -eq 1 ] || fails="$fails invalid_modes_rc1_stderr_nonempty"
[ "$ok10" -eq 1 ] || fails="$fails parent_umask_unchanged_after_subshells"

if [ -n "$fails" ]; then
  printf 'failed:%s\n' "$fails" >&2
  exit 1
fi

echo "query_022_octal_exact=true"
echo "query_022_symbolic_allowed_exact=true"
echo "query_022_portable_prefix_exact=true"
echo "symbolic_assign_rw_rx_matches_0022=true"
echo "symbolic_empty_go_maps_0077=true"
echo "dash_s_with_mode_prints_and_0133=true"
echo "allowed_octal_complement_0750=true"
echo "portable_eval_replay_restores_0077=true"
echo "invalid_modes_rc1_stderr_nonempty=true"
echo "parent_umask_unchanged_after_subshells=true"
exit 0
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
query_022_octal_exact=true
query_022_symbolic_allowed_exact=true
query_022_portable_prefix_exact=true
symbolic_assign_rw_rx_matches_0022=true
symbolic_empty_go_maps_0077=true
dash_s_with_mode_prints_and_0133=true
allowed_octal_complement_0750=true
portable_eval_replay_restores_0077=true
invalid_modes_rc1_stderr_nonempty=true
parent_umask_unchanged_after_subshells=true
```

![Bash umask 查询与符号赋值谜题：为什么允许权限写法算出来是补集掩码 终端实测输出截图](/images/bash-umask-octal-symbolic-mode-query-output.png)

前三条对应固定基准 umask 022 下的三种查询形态。`query_022_octal_exact=true` 确认无参 umask 输出精确是四位字符串 0022（脚本里用字符串等号 [ "$q1" = "0022" ] 比较而不是算术相等，避开前导零被解释成八进制的问题）；`query_022_symbolic_allowed_exact=true` 确认 umask -S 输出精确为 u=rwx,g=rx,o=rx；`query_022_portable_prefix_exact=true` 确认 umask -p 输出精确为 umask 0022（前面带内建名加空格）。三条断言同时检查了对应子 shell 重定向到临时目录的 stderr 文件全部为空（! -s 为真）且子 shell 返回码为 0，说明正常查询既不报错也不往 stderr 写任何内容。把 -S 的结果和 -p 的结果对照看就能明白：-S 展示的是被掩码过滤后「剩下允许的权限」，0022 屏蔽了组和他人的 w（写位数值 2），所以 g 和 o 只剩 r 与 x 即 rx，而 u 的三个位都不屏蔽因此保留完整的 rwx。

第四、五、六条揭开「符号赋值写的是允许位」的核心算术。`symbolic_assign_rw_rx_matches_0022=true` 在起始 0022 下执行符号赋值 u=rwx,go=rx（go=rx 是 g=rx 与 o=rx 的合并简写），随后再查 umask 得到 0022、-S 得到 u=rwx,g=rx,o=rx 两行精确文本——证明这组符号输入与查询输出互为逆运算。`symbolic_empty_go_maps_0077=true` 把组和其他的允许权限设为完全空的集合：u 允许 rwx 所以屏蔽位是 0，g 与 o 允许为空（0 位权限保留）所以全部 rwx 三位都要屏蔽，各自掩码位是 4+2+1=7，拼起来即 0077；对应的 -S 输出精确是 u=rwx,g=,o=，注意末尾不是逗号而是 g= 与 o= 两个等号右侧为空的项，Bash 保留了空权限类别而没有省略它们。`dash_s_with_mode_prints_and_0133=true` 验证带模式时叠加 -S 的特殊回显：子 shell 里依次执行 umask -S u=rw,go=r 与 umask，捕获到的 stdout 是两行——第一行 u=rw,g=r,o=r，第二行 0133。这说明加 -S 赋值会立刻往 stdout 回打一行符号结果，交互式终端能看到，脚本里用命令替换捕获时也会把这行字抓进变量。

那 0133 到底怎么算出来的？推导过程是：符号声明允许 u=rw（用户允许读 4 加写 2，不含执行 1）→ 用户被屏蔽的是 x 位，权重 1，所以用户掩码位是 1；声明允许 g=r（组只保留读 4）→ 组被屏蔽的是写 2 与执行 1，合计 3；声明允许 o=r → 其他被屏蔽位同样是 3；三位拼成高位补 0 的八进制字符串就是 0133，而允许权限位拼起来才是 0644。`allowed_octal_complement_0750=true` 用反向算术验证同一个补集关系：在子 shell 里设 umask 0027，取 c=$(umask) 为字符串 0027，用 ${c#0} 去掉一个前导零得 027，计算 $(( 8#777 - 8#${c#0} )) 即 511 减 23 得 488，再用 printf '%04o' 格式化回四位八进制得到精确字符串 0750。人工核对也吻合：0027 屏蔽组写位 2 使组剩 r-x（5）、屏蔽其他全部 7 位使其他剩 0、用户不屏蔽剩 7，允许权限正是 u=rwx(7), g=r-x(5), o=0 即 0750。

第八到第十行讲配置恢复、非法输入与父环境安全。`portable_eval_replay_restores_0077=true` 在命令替换子 shell 里先设 umask 0077，用 saved=$(umask -p) 存下字符串 umask 0077，故意改成 0022 后再 eval "$saved" 重放，随后查询得到八进制 0077 与 portable 文本 umask 0077 两行，内外 stderr 文件都为空——证明把 -p 输出存变量再 eval 是可靠的掩码备份恢复手段（当然要放在子 shell 内做实验避免 eval 非受控字符串）。`invalid_modes_rc1_stderr_nonempty=true` 把三个典型非法参数 0999（八进制里混入 9）、888（混入 8）和 zzz=xxx（类别字母 z 非法）分别放进子 shell 并把 stderr 重定向到临时目录独立文件，实测三条返回码全部是整数 1（不是 2），且三个错误文件都非空而脚本自身 stderr 干净。最后 `parent_umask_unchanged_after_subshells=true` 断言跑完前面所有修改 umask 的子 shell 后，父脚本读到的 umask 与脚本开头保存的 base 完全相同、长度仍为 4 位——子 shell 作用域隔离把父环境守得很牢。

## 常见报错与排查对照

下面这张表整理了在 shell 脚本里使用 umask 时最常见的计算误会、解析陷阱与平台差异。遇到「算出来的权限数不对」「脚本改完权限后面全乱」「磁盘查到的权限和 umask 对不上」这三类问题时，可以先按表对照是符号补集方向搞反了、算术进制没写 8#、忘了包进子 shell，还是把 MSYS 的 NTFS ACL 映射与内建掩码混为一谈。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 写 u=rw,go=r 后查 umask 变成 0133 以为出错 | 把符号模式当成屏蔽位来理解，实际上等号右边写的是允许保留的权限集合 | 记住补集公式：掩码等于 0777 减去允许权限八进制数；想直接看允许位用 umask -S |
| 用 $(umask) 直接做十进制数学运算得到怪数字 | 带前导零的数字在 Bash 算术展开里默认按八进制解释，0022 被当成十进制 18 | 运算时显式写 8# 进制前缀如 $(( 8#${c#0} ))，输出时用 printf 的 %04o 转回八进制字符串 |
| 在脚本里写 umask -S 加模式后变量多出符号串 | umask -S 与模式参数同传时会先设置再把符号权限打印一行到 stdout | 只想静默修改掩码就去掉 -S 写 umask 模式；想要回显时才保留 -S 并接收输出 |
| 主脚本改了 umask 后后续所有产物权限都变了 | umask 是当前 shell 进程属性且会被后续子进程继承，修改后主脚本没有还原 | 把临时修改放进子 shell 括号块或命令替换中执行，或用 umask -p 保存原值后显式恢复 |
| 重放 -p 输出后 umask 没变化或报语法错 | 复制时混入多余空白、换行或把输出包成了带引号的单字符串执行出错 | 直接 saved=$(umask -p) 原样保存并在受控环境 eval "$saved"，或用更直观的八进制恢复 |
| 非法 umask 命令失败后担心原掩码被清零 | 误以为赋值报错会留下半设置状态或把掩码重置成默认值 | 实测失败返回码为 1 且原掩码保持不变；仍建议用子 shell 隔离避免预期外错误 |
| Git Bash 下 stat 出来的权限与 umask 算术不一致 | MSYS 在 NTFS 上用 Windows ACL 模拟 POSIX 权限并叠加目录继承 ACL | 跨平台测试断言 umask 内建查询值；精确磁盘权限公式验证放在纯 Linux 环境进行 |

## 进阶：补集算术、相对修改、进制细节与多态查询组合

进阶脚本在纯 Bash 内建运算与临时目录错误重定向之上，进一步检验八组深层组合：先验证 0133 与 0644 的补集恒等式，再实测 umask -S 带不同模式时 stdout 是否只回显一行符号串；接着把类别通配 a、复合类别 ug、空权限组以及相对修改符 + 和 - 放在同一组基准 022 下跑精确序列比对；随后验证前导零八进制字面量与显式 8# 前缀的计算差异、三位或两位非补零输入的格式化规则；最后测试嵌套命令替换的 umask 与变量双重隔离、非法赋值失败后原掩码不变、八进制与符号两种写法产出完全一致、-S -p 联合输出与 -p 带模式参数的特殊表现。所有测试全部在 PATH bash 5.3.20 与 Git Bash 5.2.26 双端跑通且逐字节一致。

```bash
set +e
export LC_ALL=C
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

base=$(umask)

math_out=$(printf '%04o %d %d' "$(( 8#777 - 8#644 ))" "$(( 8#133 + 8#644 ))" "$(( 8#777 ))")
c1=$( { umask 022; umask u=rw,go=r; umask; umask -S; } 2>"$tmp/m1" )
exp_c1=$(printf '0133\nu=rw,g=r,o=r')

s_stdout=$( { umask 022; umask -S u=rw,go=r; } 2>"$tmp/ds1" ); rs1=$?
s_stdout2=$( { umask 022; umask -S u=rwx,go=rx; } 2>"$tmp/ds2" ); rs2=$?

modes_out=$( {
  umask 022; umask a=rw; umask; umask -S
  umask 022; umask u=rwx,g=rx,o=; umask; umask -S
  umask 022; umask ug=rw,o=; umask; umask -S
  umask 022; umask u+rw,go-r; umask; umask -S
} 2>"$tmp/modes" )
exp_modes=$(printf '0111\nu=rw,g=rw,o=rw\n0027\nu=rwx,g=rx,o=\n0117\nu=rw,g=rw,o=\n0066\nu=rwx,g=x,o=x')

c=0027
ar_out="$(( 0022 ))|$(( 8#${c#0} ))|$(( 8#0027 ))|$(printf '%04o' "$(( 8#777 - 8#27 ))")"

z_out=$( { umask 007; umask; umask -S; umask 777; umask; umask -S; umask 7; umask; umask 27; umask; } 2>"$tmp/z1" )
exp_z=$(printf '0007\nu=rwx,g=rwx,o=\n0777\nu=,g=,o=\n0007\n0027')

nest_out=$( { umask 0022; umask; b=$( { umask 0077; umask; } 2>"$tmp/nest_in" ); printf '%s\n' "$b"; umask; } 2>"$tmp/nest" )
exp_nest=$(printf '0022\n0077\n0022')

pres_out=$( { umask 0027; ( umask 0999 ) 2>"$tmp/pe1"; r1=$?; ( umask zzz=xxx ) 2>"$tmp/pe2"; r2=$?; umask; echo "$r1,$r2"; } 2>"$tmp/pe0" )
exp_pres=$(printf '0027\n1,1')

same_out=$( { umask 0133; umask; umask -S; umask u=rw,go=r; umask; umask -S; umask 0077; umask; umask -S; umask u=rwx,go=; umask; umask -S; } 2>"$tmp/same" )
exp_same=$(printf '0133\nu=rw,g=r,o=r\n0133\nu=rw,g=r,o=r\n0077\nu=rwx,g=,o=\n0077\nu=rwx,g=,o=')

sp_replay=$( { umask 022; umask -S -p; umask; } 2>"$tmp/sp0" )
exp_sp=$(printf 'umask -S u=rwx,g=rx,o=rx\n0022')
pmode_out=$( { umask 022; umask -p u=rwx,go=; } 2>"$tmp/pm" ); rpm=$?

after=$(umask)

ok1=0; [ "$math_out" = "0133 511 511" ] && [ "$c1" = "$exp_c1" ] && [ ! -s "$tmp/m1" ] && ok1=1
ok2=0; [ "$rs1" -eq 0 ] && [ "$s_stdout" = "u=rw,g=r,o=r" ] && [ ! -s "$tmp/ds1" ] && [ "$rs2" -eq 0 ] && [ "$s_stdout2" = "u=rwx,g=rx,o=rx" ] && [ ! -s "$tmp/ds2" ] && ok2=1
ok3=0; [ "$modes_out" = "$exp_modes" ] && [ ! -s "$tmp/modes" ] && ok3=1
ok4=0; [ "$ar_out" = "18|23|23|0750" ] && ok4=1
ok5=0; [ "$z_out" = "$exp_z" ] && [ ! -s "$tmp/z1" ] && ok5=1
ok6=0; [ "$nest_out" = "$exp_nest" ] && [ ! -s "$tmp/nest" ] && [ ! -s "$tmp/nest_in" ] && ok6=1
ok7=0; [ "$pres_out" = "$exp_pres" ] && [ -s "$tmp/pe1" ] && [ -s "$tmp/pe2" ] && [ ! -s "$tmp/pe0" ] && ok7=1
ok8=0; [ "$same_out" = "$exp_same" ] && [ ! -s "$tmp/same" ] && ok8=1
ok9=0; [ "$sp_replay" = "$exp_sp" ] && [ ! -s "$tmp/sp0" ] && [ "$rpm" -eq 0 ] && [ -z "$pmode_out" ] && [ ! -s "$tmp/pm" ] && ok9=1
ok10=0; [ "$after" = "$base" ] && [ -n "$base" ] && ok10=1

fails=""
[ "$ok1" -eq 1 ] || fails="$fails complement_arithmetic_0133_644"
[ "$ok2" -eq 1 ] || fails="$fails dash_s_assign_echoes_symbolic_line"
[ "$ok3" -eq 1 ] || fails="$fails category_all_and_relative_modes_exact"
[ "$ok4" -eq 1 ] || fails="$fails leading_zero_octal_arithmetic_rules"
[ "$ok5" -eq 1 ] || fails="$fails octal_padding_and_zero_mask_symbolic"
[ "$ok6" -eq 1 ] || fails="$fails subshell_umask_scope_and_var_isolation"
[ "$ok7" -eq 1 ] || fails="$fails failed_assign_keeps_previous_umask"
[ "$ok8" -eq 1 ] || fails="$fails octal_vs_symbolic_equivalence_pairs"
[ "$ok9" -eq 1 ] || fails="$fails portable_dash_s_replay_and_p_with_mode"
[ "$ok10" -eq 1 ] || fails="$fails outer_umask_preserved_across_all_tests"

if [ -n "$fails" ]; then
  printf 'failed:%s\n' "$fails" >&2
  exit 1
fi

echo "complement_arithmetic_0133_644=true"
echo "dash_s_assign_echoes_symbolic_line=true"
echo "category_all_and_relative_modes_exact=true"
echo "leading_zero_octal_arithmetic_rules=true"
echo "octal_padding_and_zero_mask_symbolic=true"
echo "subshell_umask_scope_and_var_isolation=true"
echo "failed_assign_keeps_previous_umask=true"
echo "octal_vs_symbolic_equivalence_pairs=true"
echo "portable_dash_s_replay_and_p_with_mode=true"
echo "outer_umask_preserved_across_all_tests=true"
exit 0
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
complement_arithmetic_0133_644=true
dash_s_assign_echoes_symbolic_line=true
category_all_and_relative_modes_exact=true
leading_zero_octal_arithmetic_rules=true
octal_padding_and_zero_mask_symbolic=true
subshell_umask_scope_and_var_isolation=true
failed_assign_keeps_previous_umask=true
octal_vs_symbolic_equivalence_pairs=true
portable_dash_s_replay_and_p_with_mode=true
outer_umask_preserved_across_all_tests=true
```

第一条把 0133 与 0644 的补集关系用纯数字运算钉死。`complement_arithmetic_0133_644=true` 计算 $(( 8#777 - 8#644 )) 并用 %04o 打印得 0133，同时计算 $(( 8#133 + 8#644 )) 得十进制 511，而 8#777 也是十进制 511——也就是掩码八进制 0133（十进制 91）与允许权限八进制 0644（十进制 420）相加恰好等于 0777（十进制 511）。由于每个八进制数位上的被屏蔽位与允许位互不重叠，按位异或 0777 ^ 允许位、按位取反再与 0777 相与、以及直接做减法 0777 - 允许位三者结果完全等价；子 shell 里实际设置 umask u=rw,go=r 后再查八进制和符号输出分别就是 0133 与 u=rw,g=r,o=r，数学公式和系统内建行为对得上。

第二行 `dash_s_assign_echoes_symbolic_line=true` 专门把「-S 带模式会打印」这件事隔离成单命令测试，排除了其他命令干扰。实测只跑 umask -S u=rw,go=r（外层包在起始 022 的命令替换子 shell 中）时 stdout 精确只有一行 u=rw,g=r,o=r、没有换行以外的多余内容（命令替换剥掉末尾换行后长度正好等于该字符串），返回码 0 且 stderr 文件为空；把模式换成 u=rwx,go=rx 时 stdout 同样精确为一行 u=rwx,g=rx,o=rx。这提示写配置生成器时如果想把当前符号掩码输出到文件，不要在已经赋值的同一行加 -S 还再去额外 print 一遍，否则会打出重复内容。

第三行 `category_all_and_relative_modes_exact=true` 一口气对比了四种进阶符号写法的精确八进制与 -S 序列，结果依次是：a=rw 把 u、g、o 三类统一设为允许 rw（6），屏蔽位各为 1，所以八进制 0111、符号为 u=rw,g=rw,o=rw；u=rwx,g=rx,o= 只把 other 的允许权限清空而保留 user 全部与 group 的 rx，得到八进制 0027、符号 u=rwx,g=rx,o=；ug=rw,o= 使用复合类别前缀 ug 同时指定 user 与 group 允许 rw、other 为空，得到八进制 0117、符号 u=rw,g=rw,o=。最有意思的是第四个相对修改 u+rw,go-r：以基准 0022（允许 u=rwx,g=rx,o=rx）为出发点，+ 与 - 修改的是「允许权限集合」而不是直接改掩码数字——u+rw 给用户允许集加上读写（本来就有所以不变，仍是 rwx），go-r 从组和其他的允许集里减掉读权限，原来有的 rx 被减掉 r 后只剩下执行位 x！于是允许集变成 u=rwx,g=x,o=x（对应 7、1、1），补集掩码各数位为 0、6、6，即八进制 0066，而 -S 如实打印出 u=rwx,g=x,o=x——组和其他只剩执行权限而没有读权限，这是只做八进制加减很难一眼想到的语义，实测在两端 Bash 完全一致。

第四、五、六行深入 shell 算术和输入格式边界。`leading_zero_octal_arithmetic_rules=true` 实测 $(( 0022 )) 的值是十进制 18（因为 C 风格的 0 前缀触发八进制解析，两个八进制位 2 构成 2×8+2=18），而如果写成 $(( 8#${c#0} )) 在 c 为 0027 时得十进制 23；我们还额外验证了 $(( 8#0027 ))（显式写 8# 后数字部分带前导零）同样合法且结果也是 23，不会报错——所以最坑的是「不带 8# 前缀直接算术引用带 0 的变量」，显式声明 8# 后即使有前导零也按八进制正确解释；最后 8#777 减 8#27 格式化回八进制就是 0750。`octal_padding_and_zero_mask_symbolic=true` 验证输出永远补齐四位八进制而输入位数宽松：umask 007 查询输出 0007、符号为 u=rwx,g=rwx,o=；umask 777 输出 0777、符号为三个空等号连写的 u=,g=,o=（连 user 的允许权限也是空，这代表新文件任何权限位都会被屏蔽）；umask 7 与 umask 27 两位非补零输入分别规范化为 0007 和 0027，且这些查询子 shell stderr 全空。

第七行 `subshell_umask_scope_and_var_isolation=true` 同时验证了两种子 shell 隔离。外层子 shell 设 umask 0022 并先打印一次 umask 得 0022；接着用 b=$( { umask 0077; umask; } ... ) 内层命令替换在全新子 shell 里把掩码改成 0077，把输出的 0077 字符串捕获进变量 b 并打印出来；随后外层子 shell 再执行 umask 依然打印 0022，三行拼起来精确是 0022、0077、0022，内外 stderr 文件全空。这里内层变量若想传回外层也必须靠 stdout 字符串捕获——如果只在裸子 shell 括号里给 b 赋值而不打印，外层根本读不到这个 b，这和 umask 在子 shell 里改完不影响父进程是同一个进程隔离原理的两个侧面。

第八到第十行把失败容错、等价写法与 -p 选项怪癖收口。`failed_assign_keeps_previous_umask=true` 在子 shell 里先设 umask 0027，随后在同一环境跑两个独立子 shell 执行 umask 0999 与 umask zzz=xxx 并把 stderr 写进临时文件，捕获两者的退出码 r1 和 r2，最后查询当前 umask 与两个返回码：输出精确是两行 0027 与 1,1，两个错误文件非空而外层分组 stderr 文件为空——说明非法赋值完全在修改前就被拒绝，现有掩码 0027 原封不动。`octal_vs_symbolic_equivalence_pairs=true` 对两组目标状态分别先用八进制设置、再用符号赋值覆盖设置，各记录一次八进制与一次 -S 结果：0133 与 u=rw,go=r 的四段输出完全一致，0077 与 u=rwx,go= 的四段输出也完全一致，同一段里八进制和符号写法产出无差别。

最后 `portable_dash_s_replay_and_p_with_mode=true` 与 `outer_umask_preserved_across_all_tests=true` 揭示了一个容易忽略的选项组合细节：同时写 umask -S -p（不带模式、纯查询）时 Bash 优先按 -S 形式套 -p 前缀，输出的是可重放的 umask -S u=rwx,g=rx,o=rx 加当前八进制两行文本（本例起始 022 所以第二行 0022），stderr 为空。反过来执行 umask -p u=rwx,go=（把 -p 和赋值模式放一起）时返回码虽然是 0、stderr 也为空，但 stdout 实测是空字符串、没有任何回显——也就是说 -p 只影响纯查询时的输出格式，带了模式参数设置时不会像 -S 那样回显。最后一行再次确认整轮测试结束后父 shell 的 umask 与开跑前 base 逐字相等，父环境零污染。

## 注意事项与适用边界

- umask 只约束新建文件与目录的初始权限，且只能屏蔽程序已请求的权限位；修改已存在文件权限请用 chmod，不要指望改 umask 生效。
- Bash 算术里带前导零的数字默认按八进制解析，对 umask 字符串做运算务必加 8# 前缀并用 printf %04o 输出回八进制，避免把 0022 当十进制 22。
- Windows Git Bash（MSYS）与 Cygwin 下内建 umask 查询赋值语义与 Linux 一致，但 NTFS 磁盘文件 stat 权限受 ACL 模拟层影响，自动化断言应锁定内建输出。
- umask 是进程级属性且随子 shell 与命令替换隔离，在函数或主脚本顶层直接修改会影响后续外部子进程；只想局部生效时务必包进子 shell。

