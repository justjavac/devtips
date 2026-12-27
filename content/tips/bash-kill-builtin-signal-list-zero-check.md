---
title: Bash 内建 kill 的 -l 与 -0：退出码与安全探测
slug: bash-kill-builtin-signal-list-zero-check
summary: kill -l 数字得短名、名称得数字；查表失败返回 1，缺 PID 返回 2，-0 不发信号。
category: bash-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-08-27'
publishedAt: '2026-08-27'
tags:
- bash
- kill
- signals
- shell
- git-bash
---

围绕 Bash 内建命令 kill 本身的信号字典查表、编号与名称转换、信号 0 非破坏探测和参数解析退出码做安全实测，不展开 trap 处理程序主线。

提到 Bash 里的 kill，很多人的第一反应是「结束某个进程」或「用 kill 命令杀掉后台任务」，几乎没人专门翻开手册研究它作为内建命令自带的信号字典能力。其实非交互 Bash 脚本里直接敲 kill，默认调用的就是 Bash 内建（用 type -t kill 查询返回字符串 builtin），除非你显式写 command kill 或外部路径去调用独立的 /bin/kill 可执行文件。内建 kill 提供了一套不依赖查阅系统头文件的可移植信号编号与名称互查接口：kill -l 加编号能把数字翻成信号短名，加名字能把名字翻回数字。但它在输出格式上有个极容易凭感觉写错的非对称设计：传入数字 9 时返回的并不是大家挂在嘴边的 SIGKILL，而是去掉 SIG 前缀的短名 KILL；传入无参形式的 kill -l 列出整张表时，表里的标签反而是带 SIG 前缀的长名。

信号 0（kill -0 或 kill -s 0）则是 shell 运维里最重要的非破坏性探测原语。当你给操作系统发信号的系统调用指定信号编号为 0 时，内核不会向目标进程投递任何信号，只执行两项检查：目标 PID 对应的进程当前是否存在、以及当前调用者是否有权限向它发信号。所以守护脚本或看门狗脚本想知道 pidfile 里记录的 PID 是否还在运行时，惯用写法是 if kill -0 "$pid" ...，返回 0 表示通过检查，目标进程照常运行不受任何打扰。本篇的测试严格守住安全底线：只对当前 shell 自身的 PID 即 $$ 做信号 0 探测（$$ 代表的当前 shell 必然存在且存活），绝不向 $$ 或任何真实进程发送任何非 0 的真实信号（像 kill -TERM $$ 这类自毁命令在测试里碰都不碰），也不拍脑袋编一个「大概不存在」的数字 PID 去测 kill -0 的失败分支——高 PID 空间或 PID 复用系统上根本没法保证它真不存在，断言会偶发翻车。测失败分支只用保证在解析阶段就失败的假信号名 SIG_FAKE_NAME_ZZ，并实测命令失败后 shell 依然存活。

退出码是 kill 内建另一个被普遍粗糙对待的细节。很多脚本只判断退出码非 0 就认为同一种失败，实测在本机两套 Bash 环境下（runner 实际使用的 Bash 5.3.20 Cygwin 与主进程校验 coreCode 使用的 Git Bash 5.2.26 MSYS，两端输出逐字节一致）退出码分得很清楚：-l 查不到合法信号（无论传不存在编号 999 还是假信号名）返回 1，完全不带参数的 kill（缺 PID 用法错误）返回 2，而 -0 缺 PID 参数也返回 2、-s 缺少选项值本身却返回 1。多参数查表还有一个反直觉行为：混合传入合法与非法信号时，整体返回码为 1，但 stdout 里仍然会输出合法那几项的翻译结果，并不因为整体失败而清空 stdout。理解并实测这些细节后，你在写日志信号解码、看门狗存活检查或参数校验时就不会再被非对称格式与退出码差异绊倒。

## 操作与核心参数

下面这段核心代码在临时目录内做安全自检：确认 kill 是内建、数字与名称双向查表格式、嵌套往返与 SIG 拼接、0 号信号特殊短名，再用 -0 测自身存活、用必然解析失败的假信号名测 rc 为 1 且 shell 存活、用 999 和无参 kill 测退出码 1 与 2 的区分。所有预期报错重定向进临时文件，终端只打印 8 行 xxx=true。

```bash
set +e
export LC_ALL=C
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
emit() {
  w=false
  if [ "$2" -eq 1 ]; then w=true; fi
  printf '%s=%s\n' "$1" "$w"
}
b1=0
if [ "$(type -t kill)" = "builtin" ] && [ "$(kill -l 2)" = "INT" ] && [ "$(kill -l 9)" = "KILL" ] && [ "$(kill -l 15)" = "TERM" ]; then b1=1; fi
b2=0
if [ "$(kill -l SIGINT)" = "2" ] && [ "$(kill -l INT)" = "2" ] && [ "$(kill -l int)" = "2" ]; then b2=1; fi
b3=0
if [ "$(kill -l "$(kill -l 9)")" = "9" ] && [ "SIG$(kill -l 15)" = "SIGTERM" ] && [ "$(kill -l 0)" = "EXIT" ]; then b3=1; fi
o999=$(kill -l 999 2>"$tmp/err_999"); r999=$?
b4=0
if [ "$r999" -eq 1 ] && [ -z "$o999" ] && [ -s "$tmp/err_999" ]; then b4=1; fi
ono=$(kill 2>"$tmp/err_noarg"); rno=$?
b5=0
if [ "$rno" -eq 2 ] && [ -z "$ono" ] && [ -s "$tmp/err_noarg" ]; then b5=1; fi
kill -0 "$$" 2>"$tmp/err_k0"; rk=$?
b6=0
if [ "$rk" -eq 0 ] && [ ! -s "$tmp/err_k0" ]; then b6=1; fi
of=$(kill -s SIG_FAKE_NAME_ZZ "$$" 2>"$tmp/err_fake"); rf=$?
b7=0
if [ "$rf" -eq 1 ] && [ -z "$of" ] && [ -s "$tmp/err_fake" ]; then b7=1; fi
kill -0 "$$" 2>"$tmp/err_alive"; ra=$?
b8=0
if [ "$ra" -eq 0 ] && [ ! -s "$tmp/err_alive" ]; then b8=1; fi
emit short_name_no_sig $b1
emit name_prefix_case_flexible $b2
emit roundtrip_and_sig_concat $b3
emit bad_lookup_rc1 $b4
emit no_arg_usage_rc2 $b5
emit zero_signal_self_rc0 $b6
emit fake_sig_rejected_rc1 $b7
emit shell_still_alive $b8
if [ "$b1$b2$b3$b4$b5$b6$b7$b8" = "11111111" ]; then exit 0; else exit 1; fi
```

| 实测输出、退出码与安全说明 | 内建语义与输入解析规则 | 实测输出、退出码与安全说明 |
|---|---|---|
| kill -l 接数字编号输入形式（实测） | 按信号编号查信号名，输出遵循 POSIX 短名约定（不带 SIG 前缀的大写名称） | 2 得 INT、9 得 KILL、15 得 TERM，退出码均为 0；0 号特殊返回 EXIT；前导零十进制 09 也得 KILL |
| kill -l 接信号名称输入形式（实测） | 按名称查编号：接受带 SIG 前缀或短名，名称匹配实测不区分大小写；特殊名 EXIT 对应 0 | SIGINT、INT、int、SigInt 都得字符串 2；EXIT 得 0；但 SIGEXIT 报 rc 1（EXIT 无 SIG 别名） |
| 无参数调用的 kill -l 全表（实测） | 列出内建支持的全部信号标签表，按空白可分词成独立 token 检查 | 列表里整词存在带前缀的 SIGKILL，不存在裸词 KILL；排版列宽不宜直接打印做逐字节比对 |
| kill -l <编号1> <编号2> ... | 批量模式逐个处理多个参数，每个有效翻译结果单独占一行输出到 stdout | kill -l 2 9 15 输出三行 INT、KILL、TERM（非单行空格分隔）；混合非法参数时合法行照样输出但整体 rc=1 |
| kill -0 <pid> 与 kill -s 0 <pid> | 以信号编号 0 调用系统信号检查语义：只验目标存在与发信号权限，不投递信号 | 对自身 $$ 调用返回 0 且 stderr 为空，shell 继续执行后续语句；缺 PID 操作数时属于用法错误返回 2 |
| kill -s 选项指定信号名写法（实测） | 用显式选项指定信号名或编号（kill -s TERM 语法上对应 kill -TERM）后再跟目标参数 | 本篇只测假信号名 SIG_FAKE_NAME_ZZ：解析阶段直接失败返回 1、stdout 为空、stderr 非空且进程不受损 |
| kill 缺参与非法选项解析（实测）（实测） | 缺必需 pid/jobspec 操作数属于用法错误返回 2；-s 缺选项值、非法选项 -Z 实测返回 1 | 无参 kill 与 kill -0 返回 2；单独 kill -s 与 kill -Z 返回 1，四种情况 stdout 均为空且 stderr 均非空 |

## 编写看门狗脚本的存活探测与信号日志

设想你在 Linux 或 Cygwin/MSYS 环境维护一个轻量 shell 看门狗脚本，职责是定时读取 pidfile 检查被托管的后台服务是否还在运行，并把子进程异常退出时记录的信号编号翻译成人可读的名称写进告警日志。这类脚本最常见的两个毛病：第一个毛病是在探测失败分支时图省事直接调 kill -0 却不处理 stderr，PID 已经退出时每次轮询都往系统日志里刷一行 kill: (pid) - No such process 报错噪音；反过来有人干脆在测试脚本里写一个自以为没人占用的巨大数字 PID 去断言「返回非零」，结果在某种容器或高 PID 分配环境下这个 PID 恰好存在，测试概率性失败。第二个毛病是翻译退出信号时直接把子进程退出码 137 传给 kill -l 137——137 是 shell 约定的 128 加信号编号的退出状态编码，而信号 9 对应的编号是 9 本身，信号编号表的上限在本机实测才到 64，超过 64 的 65 与 128 直接报退出码 1，查表失败拿不到名字。

用本篇实测确认的惯用法来改造看门狗会干净得多。探测存活时对脚本自己确认存在的 $$ 可放心断言返回 0（验证逻辑本身），在真实业务里检查从 pidfile 读到的 $pid 时写成 if kill -0 "$pid" 2>/dev/null; then ... 的形式——注意这里的 2>/dev/null 是脚本作者主动在探测那一行重定向掉「进程不存在或权限不足」的预期报错文本，避免无人值守轮询刷屏；而本篇预制测试脚本为了验证报错确实产生了且外层 stderr 保持绝对干净，统一把预期失败命令的 stderr 重定向到临时目录文件（如 "$tmp/err_k0"）里再断言文件非空，两种写法目的不同但都不污染外层 stderr。翻译信号名时则先确认退出码大于 128 的进程终止场景后算出信号编号 n，例如由退出状态换算信号编号后用 short=$(kill -l "$n" 2>"$tmp/err_sig") 拿短名，再拼成 "SIG$short" 得到标准长名写日志——实测信号 9 得到 KILL，拼上字面量 SIG 后正好是大家熟悉的 SIGKILL，15 拼出 SIGTERM，2 拼出 SIGINT。

如果你还想在脚本启动自检或参数预检阶段验证用户传进来的信号参数是否合法，本篇的双端实测退出码给你提供了可靠抓手：对用户传入的信号名先调 kill -l "$name" 做预检，返回 0 说明信号字典里确实存在这个信号（名称大小写不敏感、带不带 SIG 前缀都接受，但注意 EXIT 特殊），返回 1 说明查表未命中；如果发现 kill 调用返回 2，那通常是命令行本身缺了必需的 PID 操作数属于用法写错，而不是信号表查不到——两者都要报错退出业务逻辑，但日志里能写清楚是「参数缺失/用法错误（2）」还是「信号名无效（1）」。反过来，若你要在脚本里测试「非法信号名不会伤到当前 shell」，用 kill -s SIG_FAKE_NAME_ZZ "$$" 是安全的：因为信号名在 Bash 内部查表阶段就失败了，根本不会走到向内核请求投递信号的那一步。但再次提醒：这绝不意味着可以在测试里写 kill -s KILL "$$" 或 kill -TERM "$$"——那些是合法信号名，一旦解析通过就会真的把当前脚本杀掉。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
set +e
export LC_ALL=C
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
all_ok=yes

mark() {
  if [ "$2" -eq 0 ]; then
    printf '%s=true\n' "$1"
  else
    printf '%s=false\n' "$1"
    all_ok=no
  fi
}

type_out=$(type -t kill 2>"$tmp/err_type")
if [ "$type_out" = "builtin" ] && [ ! -s "$tmp/err_type" ]; then mark type_t_kill_is_builtin 0; else mark type_t_kill_is_builtin 1; fi

l2=$(kill -l 2 2>"$tmp/e2"); r2=$?
l9=$(kill -l 9 2>"$tmp/e9"); r9=$?
l15=$(kill -l 15 2>"$tmp/e15"); r15=$?
if [ "$r2" -eq 0 ] && [ "$l2" = "INT" ] && [ "$r9" -eq 0 ] && [ "$l9" = "KILL" ] && [ "$r15" -eq 0 ] && [ "$l15" = "TERM" ]; then mark num_to_short_no_sig_prefix 0; else mark num_to_short_no_sig_prefix 1; fi

n1=$(kill -l SIGINT 2>"$tmp/en1"); rn1=$?
n2=$(kill -l INT 2>"$tmp/en2"); rn2=$?
n3=$(kill -l SIGKILL 2>"$tmp/en3"); rn3=$?
n4=$(kill -l TERM 2>"$tmp/en4"); rn4=$?
n5=$(kill -l SIGTERM 2>"$tmp/en5"); rn5=$?
if [ "$rn1" -eq 0 ] && [ "$n1" = "2" ] && [ "$rn2" -eq 0 ] && [ "$n2" = "2" ] && [ "$rn3" -eq 0 ] && [ "$n3" = "9" ] && [ "$rn4" -eq 0 ] && [ "$n4" = "15" ] && [ "$rn5" -eq 0 ] && [ "$n5" = "15" ]; then mark name_with_or_without_sig_to_num 0; else mark name_with_or_without_sig_to_num 1; fi

rt9=$(kill -l "$(kill -l 9 2>"$tmp/ert1")" 2>"$tmp/ert2"); rrt9=$?
rt15_inner=$(kill -l 15 2>"$tmp/ert3"); rt15=$(kill -l "$rt15_inner" 2>"$tmp/ert4"); rrt15=$?
if [ "$rrt9" -eq 0 ] && [ "$rt9" = "9" ] && [ "$rrt15" -eq 0 ] && [ "$rt15_inner" = "TERM" ] && [ "$rt15" = "15" ]; then mark signal_roundtrip_9_and_15 0; else mark signal_roundtrip_9_and_15 1; fi

s15="SIG$(kill -l 15 2>"$tmp/es15")"
s9="SIG$(kill -l 9 2>"$tmp/es9")"
s2="SIG$(kill -l 2 2>"$tmp/es2")"
if [ "$s15" = "SIGTERM" ] && [ "$s9" = "SIGKILL" ] && [ "$s2" = "SIGINT" ]; then mark sig_prefix_concat_form 0; else mark sig_prefix_concat_form 1; fi

all_l=$(kill -l 2>"$tmp/err_list"); rc_list=$?
has_sigkill=0
has_bare_kill=0
for tok in $all_l; do
  if [ "$tok" = "SIGKILL" ]; then has_sigkill=1; fi
  if [ "$tok" = "KILL" ]; then has_bare_kill=1; fi
done
has_sub=0
case "$all_l" in *KILL*) has_sub=1 ;; esac
if [ "$rc_list" -eq 0 ] && [ -n "$all_l" ] && [ "$has_sub" -eq 1 ] && [ "$has_sigkill" -eq 1 ] && [ "$has_bare_kill" -eq 0 ]; then mark dash_l_list_tokens_sig_style 0; else mark dash_l_list_tokens_sig_style 1; fi

o999=$(kill -l 999 2>"$tmp/err_l999"); r999=$?
oname=$(kill -l NO_SUCH_SIG_ZZ 2>"$tmp/err_lname"); rname=$?
if [ "$r999" -eq 1 ] && [ -z "$o999" ] && [ -s "$tmp/err_l999" ] && [ "$rname" -eq 1 ] && [ -z "$oname" ] && [ -s "$tmp/err_lname" ]; then mark bad_signal_lookup_rc1_err 0; else mark bad_signal_lookup_rc1_err 1; fi

ono=$(kill 2>"$tmp/err_noarg"); rno=$?
if [ "$rno" -eq 2 ] && [ -z "$ono" ] && [ -s "$tmp/err_noarg" ]; then mark no_arg_kill_usage_rc2 0; else mark no_arg_kill_usage_rc2 1; fi

marker='BEFORE'
kill -0 "$$" 2>"$tmp/err_k0"; rk0=$?
marker='AFTER_ZERO_CHECK'
kill -s 0 "$$" 2>"$tmp/err_ks0"; rks0=$?
marker='STILL_ALIVE'
kill -0 "$$" 2>"$tmp/err_k0b"; rk0b=$?
if [ "$rk0" -eq 0 ] && [ "$rks0" -eq 0 ] && [ "$rk0b" -eq 0 ] && [ "$marker" = "STILL_ALIVE" ] && [ ! -s "$tmp/err_k0" ] && [ ! -s "$tmp/err_ks0" ]; then mark signal_zero_self_rc0_survives 0; else mark signal_zero_self_rc0_survives 1; fi

marker='ALIVE_BEFORE'
ofake=$(kill -s SIG_FAKE_NAME_ZZ "$$" 2>"$tmp/err_fake"); rfake=$?
marker='STILL_ALIVE_AFTER_BAD_SIGNAL'
kill -0 "$$" 2>"$tmp/err_alive0"; ralive=$?
if [ "$rfake" -eq 1 ] && [ -z "$ofake" ] && [ -s "$tmp/err_fake" ] && [ "$marker" = "STILL_ALIVE_AFTER_BAD_SIGNAL" ] && [ "$ralive" -eq 0 ]; then mark bad_signal_name_self_rc1_survives 0; else mark bad_signal_name_self_rc1_survives 1; fi

if [ "$all_ok" = "yes" ]; then exit 0; else exit 1; fi
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
type_t_kill_is_builtin=true
num_to_short_no_sig_prefix=true
name_with_or_without_sig_to_num=true
signal_roundtrip_9_and_15=true
sig_prefix_concat_form=true
dash_l_list_tokens_sig_style=true
bad_signal_lookup_rc1_err=true
no_arg_kill_usage_rc2=true
signal_zero_self_rc0_survives=true
bad_signal_name_self_rc1_survives=true
```

![Bash 内建 kill 的 -l 与 -0：退出码与安全探测 终端实测输出截图](/images/bash-kill-builtin-signal-list-zero-check-output.png)

basic 第一行 `type_t_kill_is_builtin=true` 确认了讨论对象的正确性：在非交互 Bash 脚本中直接执行 type -t kill，标准输出捕获结果精确为字符串 builtin。Bash 的命令解析顺序里内建命令优先于 PATH 搜索的外部可执行文件，所以你日常敲的 kill 默认就是 Bash 自带的内建实现（除非显式加 command、builtin 禁用或写绝对路径调用外部版本）；内建实现自己负责解析 -l、-s、-0 等选项并维护信号名称与编号的映射表。第 2、3 两行 `num_to_short_no_sig_prefix=true` 与 `name_with_or_without_sig_to_num=true` 展示查表方向不对称的核心事实。把数字编号传给 -l 时，2 返回字符串 INT、9 返回字符串 KILL、15 返回字符串 TERM，三次返回码都精确为 0——返回的是去掉 SIG 前缀的短名，不是直觉里的 SIGINT、SIGKILL、SIGTERM。反方向把名称传给 -l 时则统一返回数字形式的字符串：SIGINT 返回字符串 "2"（shell 变量里存的就是文本字符 2），不带 SIG 前缀的短名 INT 同样返回 "2"，SIGKILL 返回 "9"，而 TERM 和 SIGTERM 两种写法都精确返回 "15"，五次返回码全部为 0。`kill -l` 输出的是数字文本这一细节在 shell 里做字符串相等比较（用方括号单等号 =）或算术比较都可以，但写测试断言时建议明确按字符串字面量 "2"、"15" 核对。

第 4、5 两行 `signal_roundtrip_9_and_15=true` 与 `sig_prefix_concat_form=true` 把双向转换串成闭环和实际可用的格式化公式。`signal_roundtrip_9_and_15=true` 测试了嵌套命令替换写法 kill -l "$(kill -l 9)"：内层先由 9 查出短名 KILL，外层再把短名 KILL 查回数字，最终得到字符串 9，往返无损；另一组两步往返先用变量保存 rt 等于 kill -l 15 的结果（字符串 TERM），再调 kill -l 对该变量查询，结果精确等于字符串 15。这种「编号到短名再回原编号」往返无损的特性在写转换函数后做单元自测时特别好用——你不用为每个信号硬编码一张期望值表，只要验证 roundtrip 等于原数字且中间产物是非空字符串即可证明双向映射自洽。`sig_prefix_concat_form=true` 则直接解决「想要 SIGTERM 完整字符串怎么办」的需求：既然单查数字得到的是不带 SIG 的短名，那么直接用 shell 字符串字面量拼接，写 "SIG$(kill -l 15)" 就精确拼出 SIGTERM，写 "SIG$(kill -l 9)" 精确拼出 SIGKILL，写 "SIG$(kill -l 2)" 精确拼出 SIGINT。在告警日志、人类可读的错误报告里想输出标准大写带前缀信号名时，这一行拼接公式比手写一张 case 对照表干净得多。第 6 行 `dash_l_list_tokens_sig_style=true` 专门对比无参列表与单查短名的命名风格差异。脚本执行 all_l 捕获无参 kill -l 的标准输出（返回码为 0，输出非空字符串），按默认 IFS 空白字符拆成一个个 token 遍历检查：先用 case 通配确认整个列表里包含子串 KILL（这一断言为真），再统计整词完全等于 SIGKILL 的 token 存在标记为 1，而整词完全等于裸 KILL 的 token 标记保持 0。也就是说无参列表里列出的标签是带 SIG 前缀的长名 SIGKILL，单查数字 9 给出的却是短名 KILL——如果你写 grep 去过滤 kill -l 的无参输出，按裸 KILL 整词去 grep 会漏掉，按 SIGKILL 匹配才命中；而拿单查 kill -l 9 的结果去匹配长名列表又会反过来不匹配。另外注意为什么脚本里不直接 echo 打印整个无参列表到 stdout 做展示：kill -l 的列表排版是按多列布局排布的，列间距与换行位置容易随格式化宽度约定变化，测试脚本只把拆词后的整词存在性布尔检查作为断言并打印固定的 key=true，跨环境逐字节比对才稳定。脚本还顺手检查了 signal 0 的特殊命名（详见进阶第一行），在查表接口里 0 号也有对应的 EXIT 文本表示。

第 7、8 两行 `bad_signal_lookup_rc1_err=true` 与 `no_arg_kill_usage_rc2=true` 把两类完全不同的失败退出码用实测数字区分开。`bad_signal_lookup_rc1_err=true` 同时测了两个查表未命中样本：执行 kill -l 999（超出合法信号范围的编号）返回码精确为 1，stdout 捕获变量为空字符串，重定向到临时文件的 stderr 文件非空（大小大于 0 字节）；执行 kill -l NO_SUCH_SIG_ZZ（不存在的信号名）返回码同样精确为 1，stdout 为空、stderr 文件非空。也就是说「信号值在语法格式上是个数字或名字、但在信号表里查无此项」的失败属于查表失败，退出码是 1。紧接着 `no_arg_kill_usage_rc2=true` 测试完全不传任何参数的 kill：标准输出捕获为空字符串，stderr 文件非空，返回码精确为 2 而不是 1！原因是内建命令的参数解析器发现缺少必需的 pid 或 jobspec 操作数时，将其归类为命令用法/语法错误，按 Bash 内建惯例返回退出码 2。很多脚本写 rc 判断只写 != 0，遇到缺参数和信号写错报一样的提示文案，排查问题还得再去翻 stderr；区分 1（查表/选项参数解析未命中）与 2（缺操作数用法错误）之后，脚本内就能直接按返回码给出更准确的错误分类日志，同时重定向到 "$tmp/..." 文件的写法保证了 Bash 内建自己的报错文本全部落进临时文件，外层脚本的 stderr 严格为空。

最后两行 `signal_zero_self_rc0_survives=true` 与 `bad_signal_name_self_rc1_survives=true` 是本篇关于安全探测与非破坏性的招牌证据。`signal_zero_self_rc0_survives=true` 在脚本内设计了一个顺序标记变量 marker：起初设为 BEFORE，对当前 shell 自身 PID（$$ 展开为当前 shell 进程号，在本脚本生命周期内 100% 存在）执行 kill -0 "$$" 并把 stderr 重定向进临时文件，返回码精确为 0；随后把 marker 改成 AFTER_ZERO_CHECK，再测另一种写法 kill -s 0 "$$"（通过 -s 选项传信号编号 0）返回码同样精确为 0 且 stderr 文件为空（脚本断言 ! -s 即文件大小为 0 字节）；最后把 marker 更新为 STILL_ALIVE 并再执行一次 kill -0 "$$" 返回码依然是 0。打印时断言 marker 确实走到了 STILL_ALIVE，证明多次空信号检查后 shell 不仅没退出、后续赋值与命令全部照常按序执行。这背后的系统调用语义是：向内核请求发送编号为 0 的信号时，内核执行目标存在性与发送权限检查后直接返回，不会给目标进程投递任何信号。第 10 行 `bad_signal_name_self_rc1_survives=true` 则用假信号名证明了「解析失败零投递」：先设 marker 为 ALIVE_BEFORE，执行 ofake 捕获 kill -s SIG_FAKE_NAME_ZZ "$$"（stderr 重定向到文件）的结果，返回码精确为 1、stdout 为空、stderr 文件非空；关键是这条命令执行完以后脚本继续把 marker 改成 STILL_ALIVE_AFTER_BAD_SIGNAL，随后立刻再跑一次 kill -0 "$$" 依然返回 0——如果那条命令真把任何真实信号发给了 $$，当前 shell 进程早就被信号终止、后面的赋值和 kill -0 根本不会执行！它能毫发无损地继续跑完，直接说明无效信号名在 Bash 内建解析信号参数的阶段就报错返回了，连内核系统调用都没走到。

## 常见报错与排查对照

围绕 Bash 内建 kill 写运维或测试脚本时，报错形式主要分两类：一类是信号名/号查表与命令行参数解析失败导致的非零退出码（返回 1 或 2），另一类是把查表输出的短名/长名格式用错地方导致字符串比较不成立。下面按现象给出对应处理办法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| [ kill -l 9 = SIGKILL ] 比较失败 | 单查数字 9 输出的是不带 SIG 的短名 KILL，而等号右侧写了带前缀长名 | 改用 [ "$(kill -l 9)" = "KILL" ]，或写 "SIG$(kill -l 9)" 与 SIGKILL 比较 |
| kill -l 999 或假名字返回 1 | -l 模式下查无此信号编号或名称属于查表未命中，退出码为 1 而非用法错误的 2 | 预检用户信号参数时按 rc=1 判定「信号名无效」并捕获 stderr 文件检查非空 |
| 无参 kill 或 kill -0 返回 2 | 缺少必需的 pid/jobspec 操作数，触发内建命令用法错误返回 2 | 调用前校验 PID 参数非空；脚本判断失败类型时把 rc=2 归为用法缺失单独处理 |
| kill -l 批量结果用空格切分错 | 传多个编号给 kill -l 时每个结果独占一行，不是单行空格分隔 | 用 mapfile -t arr 按行读进数组或 while IFS= read -r 逐行处理输出 |
| kill -l 混合参数部分输出 | 多参数中既有有效项又有无效项时有效项仍写 stdout，整体退出码返回 1 | 不能假设 rc 非 0 时 stdout 必为空；批量转换后对输出逐项核对或先逐个预检 |
| kill -l SIGEXIT 返回 1 | 0 号特殊伪信号名是 EXIT，查数字 0 得 EXIT、查 EXIT 得 0，但没有 SIGEXIT 别名 | 处理退出伪信号时直接用字面名 EXIT 或编号 0，别给 EXIT 机械拼接 SIG 前缀 |
| kill -l 0x9 报 rc=1 | -l 数字入参按十进制解析，不接受 0x 十六进制前缀写法；前导零十进制 09 可以 | 传入十进制数字字符串或先在外部完成进制换算再传给 kill -l |
| kill -0 非零就断定进程已死 | kill -0 还检查调用者对目标进程的发信号权限；进程存在但权限不足同样返回非零 | 结合 stderr 错误类型（权限拒绝还是不存在）或 /proc 等系统接口进一步区分存活状态 |

## 批量查表边界、特殊信号别名与解析码细分

进阶脚本仍在 Bash 5.3.20 Cygwin 与 Git Bash 5.2.26 MSYS 双端保持完全一致的断言，重点测试 0 号信号 EXIT 名称的映射细节、多参数 -l 的按行输出与部分成功语义、数字进制解析、宿主信号表上限以及缺参数与非法选项的退出码差异。

```bash
set +e
export LC_ALL=C
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
all_ok=yes

mark() {
  if [ "$2" -eq 0 ]; then
    printf '%s=true\n' "$1"
  else
    printf '%s=false\n' "$1"
    all_ok=no
  fi
}

z0=$(kill -l 0 2>"$tmp/ez0"); rz0=$?
zn=$(kill -l EXIT 2>"$tmp/ezn"); rzn=$?
zsig=$(kill -l SIGEXIT 2>"$tmp/ezs"); rzs=$?
if [ "$rz0" -eq 0 ] && [ "$z0" = "EXIT" ] && [ "$rzn" -eq 0 ] && [ "$zn" = "0" ] && [ "$rzs" -eq 1 ] && [ -z "$zsig" ] && [ -s "$tmp/ezs" ]; then mark signal_zero_table_name_is_exit 0; else mark signal_zero_table_name_is_exit 1; fi

outm=$(kill -l 2 9 15 2>"$tmp/err_multi"); rcm=$?
mapfile -t arr <<< "$outm"
if [ "$rcm" -eq 0 ] && [ "${#arr[@]}" -eq 3 ] && [ "${arr[0]}" = "INT" ] && [ "${arr[1]}" = "KILL" ] && [ "${arr[2]}" = "TERM" ]; then mark multi_num_l_one_name_per_line 0; else mark multi_num_l_one_name_per_line 1; fi

outx=$(kill -l 2 999 15 2>"$tmp/err_mix"); rcx=$?
mapfile -t marr <<< "$outx"
if [ "$rcx" -eq 1 ] && [ "${#marr[@]}" -eq 2 ] && [ "${marr[0]}" = "INT" ] && [ "${marr[1]}" = "TERM" ] && [ -s "$tmp/err_mix" ]; then mark mixed_valid_invalid_l_partial_stdout 0; else mark mixed_valid_invalid_l_partial_stdout 1; fi

l09=$(kill -l 09 2>"$tmp/e09"); r09=$?
ohx=$(kill -l 0x9 2>"$tmp/ehx"); rhx=$?
oemp=$(kill -l "" 2>"$tmp/eemp"); remp=$?
if [ "$r09" -eq 0 ] && [ "$l09" = "KILL" ] && [ "$rhx" -eq 1 ] && [ -z "$ohx" ] && [ -s "$tmp/ehx" ] && [ "$remp" -eq 1 ] && [ -z "$oemp" ] && [ -s "$tmp/eemp" ]; then mark numeric_decimal_not_hex_rules 0; else mark numeric_decimal_not_hex_rules 1; fi

lo64=$(kill -l 64 2>"$tmp/e64"); r64=$?
lo63=$(kill -l 63 2>"$tmp/e63"); r63=$?
lo65=$(kill -l 65 2>"$tmp/e65"); r65=$?
lo128=$(kill -l 128 2>"$tmp/e128"); r128=$?
if [ "$r64" -eq 0 ] && [ "$lo64" = "RTMAX" ] && [ "$r63" -eq 0 ] && [ "$lo63" = "RTMAX-1" ] && [ "$r65" -eq 1 ] && [ -s "$tmp/e65" ] && [ "$r128" -eq 1 ] && [ -s "$tmp/e128" ]; then mark host_signal_table_range_64_max 0; else mark host_signal_table_range_64_max 1; fi

oz=$(kill -0 2>"$tmp/err_znopid"); rzp=$?
if [ "$rzp" -eq 2 ] && [ -z "$oz" ] && [ -s "$tmp/err_znopid" ]; then mark kill_zero_missing_pid_usage_rc2 0; else mark kill_zero_missing_pid_usage_rc2 1; fi

os1=$(kill -s 2>"$tmp/err_snoarg"); rs1=$?
os2=$(kill -s SIG_FAKE_NAME_ZZ 2>"$tmp/err_sfnpid"); rs2=$?
if [ "$rs1" -eq 1 ] && [ -z "$os1" ] && [ -s "$tmp/err_snoarg" ] && [ "$rs2" -eq 1 ] && [ -z "$os2" ] && [ -s "$tmp/err_sfnpid" ]; then mark dash_s_missing_optarg_or_pid_rc1 0; else mark dash_s_missing_optarg_or_pid_rc1 1; fi

obad=$(kill -Z 2>"$tmp/err_badopt"); rbad=$?
if [ "$rbad" -eq 1 ] && [ -z "$obad" ] && [ -s "$tmp/err_badopt" ]; then mark invalid_option_flag_rc1_stderr 0; else mark invalid_option_flag_rc1_stderr 1; fi

marker='STEP0'
kill -0 "$$" 2>"$tmp/s1"; k1=$?
marker="${marker}_S1"
kill -s 0 "$$" 2>"$tmp/s2"; k2=$?
marker="${marker}_S2"
kill -0 -- "$$" 2>"$tmp/s3"; k3=$?
marker="${marker}_S3"
if [ "$k1" -eq 0 ] && [ "$k2" -eq 0 ] && [ "$k3" -eq 0 ] && [ "$marker" = "STEP0_S1_S2_S3" ] && [ ! -s "$tmp/s1" ] && [ ! -s "$tmp/s2" ] && [ ! -s "$tmp/s3" ]; then mark dash_zero_dash_s_0_end_options_equiv 0; else mark dash_zero_dash_s_0_end_options_equiv 1; fi

ci1=$(kill -l int 2>"$tmp/ci1"); c1=$?
ci2=$(kill -l sigint 2>"$tmp/ci2"); c2=$?
ci3=$(kill -l SigInt 2>"$tmp/ci3"); c3=$?
if [ "$c1" -eq 0 ] && [ "$ci1" = "2" ] && [ "$c2" -eq 0 ] && [ "$ci2" = "2" ] && [ "$c3" -eq 0 ] && [ "$ci3" = "2" ]; then mark signal_name_case_insensitive_lookup 0; else mark signal_name_case_insensitive_lookup 1; fi

if [ "$all_ok" = "yes" ]; then exit 0; else exit 1; fi
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
signal_zero_table_name_is_exit=true
multi_num_l_one_name_per_line=true
mixed_valid_invalid_l_partial_stdout=true
numeric_decimal_not_hex_rules=true
host_signal_table_range_64_max=true
kill_zero_missing_pid_usage_rc2=true
dash_s_missing_optarg_or_pid_rc1=true
invalid_option_flag_rc1_stderr=true
dash_zero_dash_s_0_end_options_equiv=true
signal_name_case_insensitive_lookup=true
```

进阶第 1 行 `signal_zero_table_name_is_exit=true` 揭示了信号 0 在 kill -l 字典里的专属别名规则，正好与基础篇的 -0 空信号遥相呼应。脚本实测三个方向：执行 kill -l 0 返回码 0，输出字符串精确为 EXIT；反过来执行 kill -l EXIT 返回码 0，输出字符串精确为数字 "0"；但是如果机械地按「名字都能加 SIG 前缀」的直觉去执行 kill -l SIGEXIT，返回码精确为 1、stdout 为空、stderr 文件非空！这说明 EXIT 是 Bash 为 0 号信号（shell trap EXIT 退出伪信号同根同源的概念）提供的特殊名字，它在名字查表时只接受 EXIT 本身，并没有像 SIGINT/SIGINT 那样自动注册 SIGEXIT 别名。把 basic 的编号查短名规则和这一行合起来看就形成一个完整特例：普通信号加 SIG 前缀或不加都认（如 SIGTERM 和 TERM 都得 15），唯独特殊项 EXIT 加 SIG 反而不认——如果你在代码里写通用的 "SIG$name" 归一化函数，记得把 name 为 EXIT 的情况排除在外。第 2、3 两行 `multi_num_l_one_name_per_line=true` 与 `mixed_valid_invalid_l_partial_stdout=true` 纠正了多参数查表的两个高频想象错误。很多人以为 kill -l 2 9 15 会像无参 kill -l 一样输出一行空格分隔的文本，脚本用 mapfile -t arr 按换行把输出读进 Bash 数组后实测：返回码为 0，数组元素个数精确为 3，第 0、1、2 号元素依次精确为 INT、KILL、TERM——也就是说多参数模式下每一个有效信号名称都单独占标准输出的一行！这对写脚本非常有用：用 while IFS= read -r line 或 mapfile 就能干净地按顺序消费结果，不需要自己按列宽对齐规则去切列。`mixed_valid_invalid_l_partial_stdout=true` 更进一步测试了「夹带一个坏苹果」的情形：执行 kill -l 2 999 15（三个参数中间夹了一个超范围编号 999），整体返回码精确为 1，stderr 文件非空，但标准输出捕获后用 mapfile 读进数组的元素个数精确为 2，两个元素依次精确为 INT 和 TERM！也就是说内建 kill 并没有「遇到一个非法参数就中止后面全部处理并清空输出」，而是继续处理了第 3 个参数 15 并正常输出了 TERM，把 999 的报错写进 stderr，最后用一个汇总的非零退出码 1 告知调用方「这批参数里至少有项没处理成功」。这个行为对脚本解析是个重要警告：如果你的代码只检查 rc 非 0 就丢弃 stdout 那是对的（因为结果不完整），但如果你只读 stdout 不检查返回码，就会漏掉失败项；反过来如果你写「rc 非 0 时 stdout 一定为空」的通用测试假设，在批量模式下必挂。

第 4、5 两行 `numeric_decimal_not_hex_rules=true` 与 `host_signal_table_range_64_max=true` 把数字入参的词法解析规则和本机信号表数值边界测了出来。`numeric_decimal_not_hex_rules=true` 测了三种数字文本形式：kill -l 09（带前导零的两位数字文本）返回码 0，输出精确为 KILL——说明前导零被当作普通十进制写法接受，不会像某些 shell 算术展开那样把 09 当成非法八进制报错；kill -l 0x9（带 0x 十六进制前缀）返回码精确为 1、stdout 为空、stderr 非空——查表数字参数不认 C 语言式的 0x 十六进制前缀；kill -l ""（空字符串参数）返回码也是 1、stdout 为空、stderr 非空，与缺参数的返回码 2 区分开（空字符串是一个提供了但内容非法的操作数，缺参数则是一个操作数都没给）。`host_signal_table_range_64_max=true` 则探测了本机信号编号的上界位置：kill -l 64 返回码 0 且输出精确为 RTMAX（实时信号最大值），kill -l 63 返回码 0 且输出精确为 RTMAX-1；而紧邻的下一个整数 kill -l 65 返回码精确为 1 且 stderr 非空，更大的 kill -l 128 返回码同样为 1 且 stderr 非空。这条边界在本机 Bash 5.3.20 Cygwin 与 Git Bash 5.2.26 MSYS 两端完全一致（本机 Cygwin/MSYS 信号表最大编号为 64），它同时解释了为什么绝不能把 shell 退出状态 128+n 里的 128 或 137 直接丢给 kill -l：信号编号本身远小于 128。不过可移植性上仍要注意实时信号区间和可用编号属于平台 ABI 属性，跨不同 Unix 平台移植脚本时不要在代码里硬编码死 RTMAX 一定是 64 而完全不查表，写依赖具体编号区间的逻辑前先在本机跑 kill -l 探测确认。

第 6、7、8 三行 `kill_zero_missing_pid_usage_rc2=true`、`dash_s_missing_optarg_or_pid_rc1=true`、`invalid_option_flag_rc1_stderr=true` 把「返回 1 还是返回 2」的边界切得比基础篇更细，全部来自两端一致的实测结果。先看返回 2 的情况：`kill_zero_missing_pid_usage_rc2=true` 测试只写选项 -0 但完全不提供 PID 参数（即执行 kill -0 本身）——它返回码精确为 2、stdout 为空、stderr 非空，和无参裸 kill 的返回码 2 属于同一类：解析器确认完选项后检查位置参数列表发现缺少必需的目标 pid/jobspec 操作数，按用法错误退出码 2 处理。再看返回 1 的三组对照：`dash_s_missing_optarg_or_pid_rc1=true` 测了两个 -s 相关失败——第一个是直接执行 kill -s（-s 是显式指定信号的选项，它自己后面必须紧跟一个信号名/号作为选项值，这里选项值本身都没给），实测返回码是 1 而不是 2，stdout 为空、stderr 非空；第二个是 kill -s SIG_FAKE_NAME_ZZ（给了假信号名作为 -s 的值，但后面不带 PID）返回码同样精确为 1、stdout 为空、stderr 非空——信号名在解析阶段就被否决了，根本轮不到检查 PID 是否缺失。`invalid_option_flag_rc1_stderr=true` 测试传入不存在的选项字母 kill -Z：返回码同样精确为 1、stdout 为空、stderr 非空。综合基础篇的无参 kill 返回 2、进阶的 kill -0 缺 PID 返回 2，与这三项 kill -s 缺选项值、-s 假名缺 PID、非法选项 -Z 返回 1 对照，可以总结出一张实用的实测分类：「目标操作数（PID）缺失」归用法错误返回 2，而「选项本身的值缺失/不合法或选项字母未识别、信号查表未命中」在这组内建实现里返回 1——它们 stderr 全都有报错内容，但数值退出码确实不同，写分支判断别把所有错误一刀切当成 1。

最后两行 `dash_zero_dash_s_0_end_options_equiv=true` 与 `signal_name_case_insensitive_lookup=true` 补齐写法变体与名称大小写两条实用规律。`dash_zero_dash_s_0_end_options_equiv=true` 用一个连续拼接的标记串验证三种空信号写法与双横杠结束选项标记：初始 marker 为 STEP0，依次执行 kill -0 "$$"（经典信号编号选项写法）、kill -s 0 "$$"（-s 加数字 0 写法）、kill -0 -- "$$"（在 PID 前加双横杠 -- 显式告诉命令行解析器后面不再解析选项——当 PID 参数以横杠开头或你想防御参数注入时的标准 shell 习惯写法），每成功一步就把标记后缀 _S1、_S2、_S3 依次拼接上去。实测三次返回码全部为 0，三个 stderr 重定向文件全部保持 0 字节空文件，最终 marker 精确等于 STEP0_S1_S2_S3。这证明 -0、-s 0 与加 -- 分隔符在信号 0 场景下语义完全等价，且信号 0 检查在成功时不产生任何 stderr 噪音。最后一行 `signal_name_case_insensitive_lookup=true` 验证信号名称解析的大小写宽容度：kill -l int（全小写短名）、kill -l sigint（全小写带前缀）、kill -l SigInt（混合大小写）三次调用返回码全为 0，输出字符串全部精确等于 "2"。结合基础篇测过的 SIGINT 大写与 INT 短名，可以得出名称输入规则的完整结论：传给 kill -l 或 -s 的信号名称在 Bash 内建里按不区分大小写方式匹配，并且自动忽略可选的 SIG 前缀（EXIT 特殊除外）；而当你用数字去查名字时，内建返回给你的永远是规范的大写短名（如 INT、KILL、TERM）——「输入宽容、输出规范」正是这类系统工具接口的典型设计哲学。

## 注意事项与适用边界

- 安全红线：测试与演示脚本只可对 $$ 使用 kill -0 / kill -s 0 空信号和必然解析失败的假信号名 SIG_FAKE_NAME_ZZ；严禁向 $$ 或任何真实 PID 发送 TERM、KILL 等真实非零信号。
- 不要用拍脑袋编造的大数字 PID（如随便猜一个 999999）去断言 kill -0 失败：PID 复用与高编号空间下该 PID 可能恰好存在导致测试偶发翻转；失败分支应测解析必败的非法参数。
- kill -0 返回 0 只代表当下该 PID 存在且你有信号权限，不能证明它还是原来那个业务进程（PID 复用）、不保证进程未卡死或不在僵尸态；严谨服务管理请配合 pidfile 加锁、启动时间或进程监督器。
- 用 Python 自测 .sh 别直接传 bash 命令名：Windows 会命中 WSL 的 System32 bash（本机 5.2.21）；应改用 shutil.which 解析路径或 Git Bash 显式路径传脚本。

