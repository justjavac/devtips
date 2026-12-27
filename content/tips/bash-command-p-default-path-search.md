---
title: Bash command -p 实测：默认 PATH 查找与函数覆盖三层分离
slug: bash-command-p-default-path-search
summary: 实测 command -p 默认 PATH 查找、函数跳过与子进程环境边界。
category: bash-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-08-24'
publishedAt: '2026-08-24'
tags:
- bash
- shell
- path
- command
---

本篇专攻 Bash 内建 `command` 的 `-p` 选项在真实执行层面的行为：当同名 shell 函数与前置污染的 `PATH` 同时存在时，`command -p` 如何跳过函数并忽略当前 `PATH`、改用系统默认搜索路径找到标准外部命令，以及它与普通 `command` 调用的边界差异。

先一句话划清选题边界：查询一个命令解析到哪个文件或函数，应该用 `type` 或 `command -v`（已有专文讲路径查询与 `hash` 缓存）；而当你真正要启动一个命令时，shell 到底执行「交互环境里的同名包装函数」还是「当前 `PATH` 目录里的可执行文件」还是「系统默认路径下的官方程序」，是另一套执行查找规则。普通调用命令时 Bash 先找函数，函数存在就优先执行函数；加上不带 `-p` 的 `command` 则抑制函数查找，但仍按当前 shell 的 `PATH` 变量逐个目录搜索外部程序；`command -p` 在抑制函数查找之外再叠加一层「用内建的默认 PATH 搜索标准工具」，两层开关互相独立又经常被人混为一谈。

为了把三层候选同时摆上台面又不污染宿主环境，本篇在临时目录里造了一个 `fakebin` 目录：里面放输出 `'FAKE_UNAME_MARKER'` 的假 `uname` 脚本和系统默认路径里绝不存在的私有工具 `dt_custom_tool_77`，再叠加输出 `'FUNC_UNAME_MARKER'` 的同名函数 `uname()`。我们在 Bash 5.3.20（Cygwin）与 Git Bash 5.2.26（MSYS）两端各跑了多轮完整脚本，结果逐字节一致：前置 fakebin 后普通 `command uname` 拿到假文件标记，`command -p uname` 不拿假标记且返回码为 0、输出非空；同名函数存在时三者分别命中函数、假文件和真实系统命令。

进阶部分还验证了几个教程里很少写全的细节。第一，`-p` 同样影响 `command -pv` 与 `command -pV` 的查找定位，但 `type -p` 与 `type -P` 名字里虽有字母 `p` 却仍然按当前 `PATH` 找文件，两种字母 `p` 的含义完全不同。第二，`command -p` 只改变 shell 用来「找到可执行文件」的路径来源，并不会把一份干净的新 `PATH` 写进子进程的环境变量——实测在污染 PATH 下用 `command -p env` 启动子进程，子进程打印出的环境变量里依然带着 fakebin 目录。第三，把 `PATH` 清空成空目录后 `command -p` 调外部标准命令照样成功，脚本块内自身的判断与清理也必须严格只用内建命令才不会自缚手脚。

## 操作与核心参数

下面这段核心代码在临时目录创建假 `uname`、私有工具与空目录三个道具，分别在 PATH 前置、函数叠加和空 PATH 三组子 shell 中做执行对照，只断言跨平台恒成立的标记与退出码条件，不打印真实 `uname` 文本。

它覆盖普通 `command` 找假文件、`command -p` 忽略污染路径、私有工具在默认路径缺失与空 PATH 下 `-p` 仍成功等关键对照，输出八行固定 `=true` 短行，`trap` 自动清理临时目录。

```bash
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/fakebin" "$tmp/empty_bin"
orig_path="$PATH"
printf '#!/bin/sh\nprintf "FAKE_UNAME_MARKER\n"\n' > "$tmp/fakebin/uname"
printf '#!/bin/sh\nprintf "CUSTOM_TOOL_MARKER\n"\n' > "$tmp/fakebin/dt_custom_tool_77"
chmod +x "$tmp/fakebin/uname" "$tmp/fakebin/dt_custom_tool_77"
emit_if() { if [ "$2" = '1' ]; then printf '%s=true\n' "$1"; else exit 1; fi; }
d_out=$("$tmp/fakebin/uname" 2>"$tmp/e0"); d_rc=$?
b0=0; [ "$d_rc" -eq 0 ] && [ "$d_out" = 'FAKE_UNAME_MARKER' ] && b0=1
emit_if fake_script_direct_ok "$b0"
g1=$( (
  export PATH="$tmp/fakebin:$orig_path"
  a=$(command uname 2>"$tmp/e1"); arc=$?
  b=$(command -p uname 2>"$tmp/e2"); brc=$?
  r1=0; [ "$a" = 'FAKE_UNAME_MARKER' ] && [ "$arc" -eq 0 ] && r1=1
  r2=0; [ "$b" != 'FAKE_UNAME_MARKER' ] && [ -n "$b" ] && [ "$brc" -eq 0 ] && r2=1
  c=$(command dt_custom_tool_77 2>"$tmp/e3")
  command -p dt_custom_tool_77 >"$tmp/o4" 2>"$tmp/e4"; drc=$?
  r3=0; [ "$c" = 'CUSTOM_TOOL_MARKER' ] && [ "$drc" -ne 0 ] && [ -s "$tmp/e4" ] && r3=1
  printf '%s %s %s\n' "$r1" "$r2" "$r3"
) )
read -r r1 r2 r3 <<< "$g1"
emit_if path_pre_plain_hits_fake "$r1"
emit_if path_pre_command_p_real_uname "$r2"
emit_if custom_tool_only_current_path "$r3"
g2=$( (
  export PATH="$tmp/fakebin:$orig_path"
  uname() { printf 'FUNC_UNAME_MARKER\n'; }
  f1=$(uname); f2=$(command uname); f3=$(command -p uname 2>"$tmp/e5"); f3rc=$?
  x1=0; [ "$f1" = 'FUNC_UNAME_MARKER' ] && x1=1
  x2=0; [ "$f2" = 'FAKE_UNAME_MARKER' ] && x2=1
  x3=0; [ "$f3" != 'FUNC_UNAME_MARKER' ] && [ "$f3" != 'FAKE_UNAME_MARKER' ] && [ -n "$f3" ] && [ "$f3rc" -eq 0 ] && x3=1
  printf '%s %s %s\n' "$x1" "$x2" "$x3"
) )
read -r x1 x2 x3 <<< "$g2"
emit_if fn_direct_hits_function "$x1"
emit_if command_no_p_hits_fake "$x2"
emit_if command_p_bypasses_fn_and_fake "$x3"
g3=$( (
  export PATH="$tmp/empty_bin"
  command uname 2>"$tmp/e6"; erc=$?
  ec=$(command -p uname 2>"$tmp/e7"); ecrc=$?
  x=0; [ "$erc" -ne 0 ] && [ "$ecrc" -eq 0 ] && [ -n "$ec" ] && x=1
  printf '%s\n' "$x"
) )
emit_if empty_path_command_p_still_works "$g3"
[ "$PATH" = "$orig_path" ] && [ "$(type -t command)" = 'builtin' ] || exit 1
```

| 本篇实测命中对象与退出码 | 命令查找作用域与开关 | 本篇实测命中对象与退出码 |
|---|---|---|
| 普通直接调用 `uname`（或函数名） | 按 shell 命令查找顺序，同名 shell 函数优先于 `PATH` 外部文件 | 定义同名函数后输出函数里的标记，`type -t` 显示为 `function` |
| `command uname`（不带 `-p`） | 抑制函数查找，但仍按当前 `PATH` 变量搜索外部可执行文件 | 前置 fakebin 后跳过函数并命中假文件输出 `FAKE` 标记，返回码为 0 |
| `command -p uname`（带 `-p`） | 抑制函数查找，同时忽略当前 `PATH` 改用默认标准路径搜外部命令 | 三层都存在时直达真实系统 `uname`，输出非空非标记且返回码为 0 |
| `command -pv` 与 `command -pV` 组合 | 在仅查找路径（小写 v）或详细描述（大写 V）模式叠加默认路径查找 | 前置 fakebin 时两者都不落到假文件路径，退出码均为 0 |
| `type -p` 与 `type -P` 辨析 | `type` 的 `-p` 表示按路径查找文件，并不等价于 `command -p` | 在 fakebin 前置时这两个 `type` 形式结果都与 `command -v` 相同指向假目录 |
| `command -p -- uname` 与内建目标 | `--` 表示选项结束；`-p` 默认路径只作用于外部命令文件查找 | `--` 不影响 `-p` 语义；PATH 为空目录时 `command -p printf` 等内建仍可用 |
| 外部子进程继承的 `PATH` 环境变量 | `-p` 只改 shell 查找用的路径，不改写传给子进程的环境变量本身 | 污染 PATH 下执行 `command -p env` 输出仍包含假目录路径 |

## 高权限安装脚本抵御 PATH 劫持与函数包装

设想你在维护一个系统安装器或高权限运维脚本，调用方可能来自交互式 shell，也可能来自自动化平台：交互环境里用户常把自定义函数或别名包装进当前会话，或者把个人工具目录（如 `~/bin`）甚至来源不明的临时目录放在 `PATH` 最前面。如果脚本里直接写 `uname` 或 `id`，shell 可能先去执行用户定义的同名函数，或者执行被恶意塞进 `PATH` 前部的伪造可执行脚本（典型的 PATH 劫持或路径注入风险）。此时只想安全地调一次系统标准工具，单命令粒度最直接的办法就是写成 `command -p 工具名`：它既跳过用户会话里的同名函数，又不在被污染的当前 `PATH` 目录列表里翻找，直接在内建默认标准路径里定位系统工具。

不过落地时要把两条纪律写进代码规范。第一条是「私有工具不要用 `-p`」：你的项目私有脚本、CI 工作区临时下载的工具、或者放在 `~/bin` 与项目本地依赖目录里的程序本来就不在系统默认 PATH 上，`command -p` 去调它们只会得到非零退出码和错误流输出（本篇私有工具实测就是如此）。这类工具要么在脚本开头统一显式设置一份受信任的固定 `PATH`，要么直接写绝对路径调用；`-p` 只适合调用系统标准目录里的通用命令。第二条是「别假设 `-p` 净化了子进程环境」：本篇进阶实测证明，被 `-p` 找到并启动的系统程序仍继承调用方当前的 `PATH` 环境变量；如果这个系统程序内部又用 `PATH` 去启动别的子工具，孙进程依旧可能撞上伪造文件。

因此对安全等级高的安装器、setuid 包装脚本或特权运维脚本，更彻底的做法是在脚本开头尽早执行类似 `PATH='/usr/sbin:/usr/bin:/sbin:/bin'` 的全局固定赋值并导出（必要时同时清理 `BASH_ENV`、`ENV` 等危险环境变量），让脚本内所有直接和间接外部子进程都在干净 PATH 下运行；而 `command -p` 则非常适合做局部、临时、不想改动全局环境的单点防护，或者作为审计已有脚本时的最小侵入补丁。测试这类脚本时要记住环境隔离：所有改 `PATH`、定义函数的实验都放进括号子 shell 里执行，避免实验代码本身把当前测试脚本的环境搞坏。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/fakebin" "$tmp/empty_bin"
orig_path="$PATH"

printf '#!/bin/sh\nprintf "FAKE_UNAME_MARKER\n"\n' > "$tmp/fakebin/uname"
printf '#!/bin/sh\nprintf "CUSTOM_TOOL_MARKER\n"\n' > "$tmp/fakebin/dt_custom_tool_77"
chmod +x "$tmp/fakebin/uname" "$tmp/fakebin/dt_custom_tool_77"

direct_out=$("$tmp/fakebin/uname" 2>"$tmp/err_direct")
direct_rc=$?
custom_direct_out=$("$tmp/fakebin/dt_custom_tool_77" 2>"$tmp/err_cd")
custom_direct_rc=$?
b_setup=0
if [ "$direct_rc" -eq 0 ] && [ "$direct_out" = 'FAKE_UNAME_MARKER' ] && [ "$custom_direct_rc" -eq 0 ] && [ "$custom_direct_out" = 'CUSTOM_TOOL_MARKER' ]; then
  b_setup=1
fi

g_path=$( (
  export PATH="$tmp/fakebin:$orig_path"
  p_out=$(command uname 2>"$tmp/err_p"); p_rc=$?
  t_out=$(type -t uname 2>"$tmp/err_t")
  c_out=$(command -p uname 2>"$tmp/err_cp"); c_rc=$?
  k_out=$(command dt_custom_tool_77 2>"$tmp/err_k"); k_rc=$?
  command -p dt_custom_tool_77 >"$tmp/out_c_cp" 2>"$tmp/err_c_cp"; cc_rc=$?
  s1=0; s2=0; s3=0; s4=0
  if [ "$p_out" = 'FAKE_UNAME_MARKER' ] && [ "$p_rc" -eq 0 ] && [ "$t_out" = 'file' ]; then s1=1; fi
  if [ "$c_out" != 'FAKE_UNAME_MARKER' ] && [ "$c_rc" -eq 0 ] && [ -n "$c_out" ]; then s2=1; fi
  if [ "$k_out" = 'CUSTOM_TOOL_MARKER' ] && [ "$k_rc" -eq 0 ]; then s3=1; fi
  if [ "$cc_rc" -ne 0 ] && [ -s "$tmp/err_c_cp" ] && [ ! -s "$tmp/out_c_cp" ]; then s4=1; fi
  printf '%s %s %s %s\n' "$s1" "$s2" "$s3" "$s4"
) )
read -r b_path_fake b_path_cp b_custom_plain b_custom_cp <<< "$g_path"

g_fn=$( (
  export PATH="$tmp/fakebin:$orig_path"
  uname() { printf 'FUNC_UNAME_MARKER\n'; }
  f_plain=$(uname 2>"$tmp/err_f1"); f_plain_rc=$?
  f_cmd=$(command uname 2>"$tmp/err_f2"); f_cmd_rc=$?
  f_cp=$(command -p uname 2>"$tmp/err_f3"); f_cp_rc=$?
  t_fn=$(type -t uname)
  f1=0; f2=0; f3=0
  if [ "$f_plain" = 'FUNC_UNAME_MARKER' ] && [ "$f_plain_rc" -eq 0 ] && [ "$t_fn" = 'function' ]; then f1=1; fi
  if [ "$f_cmd" = 'FAKE_UNAME_MARKER' ] && [ "$f_cmd_rc" -eq 0 ]; then f2=1; fi
  if [ "$f_cp" != 'FUNC_UNAME_MARKER' ] && [ "$f_cp" != 'FAKE_UNAME_MARKER' ] && [ -n "$f_cp" ] && [ "$f_cp_rc" -eq 0 ]; then f3=1; fi
  printf '%s %s %s\n' "$f1" "$f2" "$f3"
) )
read -r b_fn_plain b_fn_cmd b_fn_cp <<< "$g_fn"

b_empty=$( (
  export PATH="$tmp/empty_bin"
  command uname >"$tmp/out_e_plain" 2>"$tmp/err_e_plain"; eprc=$?
  ecp=$(command -p uname 2>"$tmp/err_e_cp"); ecprc=$?
  t_builtin=$(type -t command)
  r=0
  if [ "$eprc" -ne 0 ] && [ ! -s "$tmp/out_e_plain" ] && [ "$ecprc" -eq 0 ] && [ -n "$ecp" ] && [ "$t_builtin" = 'builtin' ]; then r=1; fi
  printf '%s' "$r"
) )

b_outer=0
if [ "$PATH" = "$orig_path" ] && [ "$(type -t command)" = 'builtin' ] && [ "$(type -t uname)" != 'function' ]; then
  b_outer=1
fi

vals="$b_setup $b_path_fake $b_path_cp $b_custom_plain $b_custom_cp $b_fn_plain $b_fn_cmd $b_fn_cp $b_empty $b_outer"
if [ "$vals" != '1 1 1 1 1 1 1 1 1 1' ]; then
  printf 'failed flags: %s\n' "$vals" >&2
  exit 1
fi
printf '%s=true\n' setup_fake_scripts_direct_ok
printf '%s=true\n' path_pre_plain_hits_fake_file
printf '%s=true\n' path_pre_command_p_ignores_fake
printf '%s=true\n' custom_tool_plain_command_finds
printf '%s=true\n' custom_tool_command_p_misses_rc_err
printf '%s=true\n' fn_override_plain_hits_function
printf '%s=true\n' command_no_p_skips_fn_hits_fake
printf '%s=true\n' command_p_skips_both_fn_and_fake
printf '%s=true\n' empty_path_plain_fails_cp_ok
printf '%s=true\n' outer_path_untouched_command_builtin
exit 0
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
setup_fake_scripts_direct_ok=true
path_pre_plain_hits_fake_file=true
path_pre_command_p_ignores_fake=true
custom_tool_plain_command_finds=true
custom_tool_command_p_misses_rc_err=true
fn_override_plain_hits_function=true
command_no_p_skips_fn_hits_fake=true
command_p_skips_both_fn_and_fake=true
empty_path_plain_fails_cp_ok=true
outer_path_untouched_command_builtin=true
```

![Bash command -p 实测：默认 PATH 查找与函数覆盖三层分离 终端实测输出截图](/images/bash-command-p-default-path-search-output.png)

第一行 `setup_fake_scripts_direct_ok=true` 是实验有效性的前置自检：用绝对路径直接执行临时目录里的假 `uname` 和私有工具 `dt_custom_tool_77`，两者的退出码都精确为 `0`、标准输出分别精确等于 `'FAKE_UNAME_MARKER'` 和 `'CUSTOM_TOOL_MARKER'`。两个假脚本首行写的是绝对路径 shebang `#!/bin/sh`（不通过 `env` 去 PATH 找解释器），脚本体只用 shell 内建 `printf` 打印固定标记——这样即使后面把测试子 shell 的 `PATH` 改得再乱，假脚本自身也不会因为找不到解释器或外部打印工具而失效，后续差异就能纯粹归因于命令查找规则。外层在实验前用 `mktemp -d` 建临时目录、写好文件后 `chmod +x`，并注册 `trap` 在脚本退出时清理目录。

第二到第五行覆盖没有同名函数、仅 `PATH` 被前置污染时的表现。`path_pre_plain_hits_fake_file=true` 在子 shell 把假目录拼到原始 `PATH` 前面后运行 `command uname`，输出精确是假标记、退出码为 `0`，同时 `type -t uname` 精确等于 `'file'`（`uname` 在 Bash 里本身不是内建命令而是外部程序，所以类型是 `file`）。`path_pre_command_p_ignores_fake=true` 在同一污染 PATH 下执行 `command -p uname`，断言输出不等于假标记、退出码精确为 `0`、输出字符串非空三项同时成立。这里刻意不断言真实 `uname` 输出等于某个固定字符串，因为 Cygwin 与 MSYS 两套环境真实 `uname` 打印的内核标识前缀不同，用「非假标记加非空加返回码 0」这组不变量既严格证明跑的是系统真程序，又保证跨运行端 stdout 逐字节一致。`custom_tool_plain_command_finds=true` 显示普通 `command dt_custom_tool_77` 能按当前 PATH 找到假目录里独有的私有工具并输出定制标记；`custom_tool_command_p_misses_rc_err=true` 换成 `command -p dt_custom_tool_77` 后退出码非零、重定向进临时文件的 stderr 非空且 stdout 文件为空，因为默认系统路径里根本没有这个临时私有命令。`command -p` 的契约是「保证找到标准工具」，不是「保证找到你机器上的任何命令」。从实现层面理解，`-p` 传给外部命令搜索的那套路径并不是去读取一个叫默认 PATH 的环境变量文件，而是 Bash 自身编译时内建的一份保底路径常量；所以即便你像第九行那样把 `PATH` 环境变量本身改成空目录，Bash 内部那份保底路径依然在内存里完好无损，照样能定位到 `/usr/bin` 或对应系统目录下的 `uname`。这也是为什么 `command` 是内建命令对这套机制如此重要：如果 `command` 本身是外部二进制程序，在空 PATH 下连启动它这一步都会失败，而它作为内建只需要 Bash 进程本身存在就能执行查找逻辑。

第六到第八行把同名 shell 函数加进同一污染 PATH 子 shell，形成函数、假文件、系统真程序三层同时存在的对照矩阵。`fn_override_plain_hits_function=true` 里直接调用 `uname` 精确得到 `'FUNC_UNAME_MARKER'` 且 `type -t uname` 为 `'function'`，说明普通命令查找中函数优先级高于 PATH 文件。`command_no_p_skips_fn_hits_fake=true` 执行不带 `-p` 的 `command uname`，函数被跳过、输出变成假文件的 `'FAKE_UNAME_MARKER'` 且返回码为 0——`command` 本身的职责就是抑制函数层，但它没有忽略 `PATH` 变量，所以第二步落到了 fakebin。`command_p_skips_both_fn_and_fake=true` 执行 `command -p uname`，输出既不等于函数标记也不等于假文件标记，非空且返回码精确为 `0`：`-p` 把外部文件搜索的目录列表也换成默认标准路径，因此穿透前两层直达系统目录。用一张三行对照来记：普通调用三层里先碰函数；`command` 砍掉函数层、保留当前 PATH 文件层；`command -p` 砍掉函数层并把文件层换成默认 PATH，`-p` 与 `command` 抑制函数是两个可叠加的独立语义。

第九、十行验证极端空 PATH 与外层环境洁净度。`empty_path_plain_fails_cp_ok=true` 在子 shell 里把 `PATH` 整个设为只含空目录的路径：普通 `command uname` 找不到命令退出码非零、stdout 文件为空，而 `command -p uname` 依然返回码精确为 `0` 且输出非空，同时子 shell 里 `type -t command` 仍是 `'builtin'`。这段子 shell 里只出现 `command`、`type`、`[`、`printf` 这类内建命令以及对 `"$tmp/..."` 文件的内建重定向，绝不调用外部 `cat`、`grep`、`wc` 或 `rm`——否则在空 PATH 下连辅助测试工具自己都找不到。`outer_path_untouched_command_builtin=true` 在所有子 shell 退出后检查外层 `PATH` 与最初保存的字符串完全相等、外层 `type -t command` 为 `'builtin'`、外层 `type -t uname` 不是 `'function'`，证明括号子 shell 把 `export` 的 PATH 改动和函数定义都封死在子进程里随退出销毁，主脚本环境一点没被污染。

## 常见报错与排查对照

下表按使用 `command`、`command -p` 与路径查找工具时最常见的失败现象整理排查方法，全部结论对应本篇双端实测条件。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 私有脚本在 `command -p` 下找不到 | 私有工具不在系统默认标准路径里，只存在于当前自定义 PATH | 私有工具改用普通调用、显式受信 PATH 或直接绝对路径执行 |
| 加了 `command` 仍执行到假程序 | 不带 `-p` 的 `command` 只跳过函数，仍按当前 PATH 搜索文件 | 确认是否需要叠加 `-p` 选项以忽略当前污染的 PATH |
| 空 PATH 测试脚本报命令找不到 | 在 PATH 被改空的代码块里调用了 `cat`、`grep` 等外部辅助命令 | 块内只用内建判断与 `printf` 拼接结果，清理由外层 trap 执行 |
| 测试后父脚本 PATH 或函数变了 | 把 `export PATH` 或函数定义直接写在当前 shell 未开子 shell | 用括号子 shell 包裹全部环境改动并在外层核对 `orig_path` |
| 跨平台断言真实 `uname` 字符串失败 | 硬编码了 Cygwin 或 MSYS 某一种系统的 `uname` 输出文本 | 断言非空、非假标记且返回码为 0 这些跨端稳定不变量 |
| 混淆 `type -p` 与 `command -p` | 以为 `type` 的 `-p` 也代表忽略当前 PATH 用默认路径 | 记住 `type -p` 仍查当前 PATH；查默认路径可用 `command -pv` |
| 系统工具间接调起的子工具被劫持 | 误以为 `command -p` 会把干净 PATH 写进子进程环境变量 | 高安全脚本在开头全局固定并导出受信任的 `PATH` 值 |

## 查找模式组合、子进程环境与内建边界

进阶脚本把 `-p` 放进更多 `command` 组合模式与对照命令里检验：与 `-v`、`-V`、`--` 组合时的默认路径查找行为、`type` 家族里带字母 `p` 的选项为何不属于同一套规则、私有工具同时被函数和假文件定义时 `-p` 为什么反而报失败。

此外专门验证两个容易被忽略的进程模型事实：一是被 `command -p` 启动的外部子进程是否继承调用方被改过的 `PATH` 环境变量（用纯内建 `[[` 模式匹配检查，不调用外部过滤工具）；二是空 PATH 下 `command -p` 调用 shell 内建 `printf` 与 `type` 及参数转发是否正常。全部测试在 Bash 5.3.20 与 Git Bash 5.2.26 双端各连跑三轮且输出逐字节一致。

```bash
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/fakebin" "$tmp/empty_bin"
orig_path="$PATH"

printf '#!/bin/sh\nprintf "FAKE_UNAME_MARKER\n"\n' > "$tmp/fakebin/uname"
printf '#!/bin/sh\nprintf "CUSTOM_TOOL_MARKER\n"\n' > "$tmp/fakebin/dt_custom_tool_77"
chmod +x "$tmp/fakebin/uname" "$tmp/fakebin/dt_custom_tool_77"

g_look=$( (
  export PATH="$tmp/fakebin:$orig_path"
  cv=$(command -v uname 2>"$tmp/e_cv"); cv_rc=$?
  cpv=$(command -pv uname 2>"$tmp/e_cpv"); cpv_rc=$?
  cpV=$(command -pV uname 2>"$tmp/e_cpV"); cpV_rc=$?
  tp=$(type -p uname 2>"$tmp/e_tp"); tp_rc=$?
  tP=$(type -P uname 2>"$tmp/e_tP"); tP_rc=$?
  dd=$(command -p -- uname 2>"$tmp/e_dd"); dd_rc=$?
  a1=0; a2=0; a3=0
  if [ "$cv_rc" -eq 0 ] && [ "$cpv_rc" -eq 0 ] && [ -n "$cpv" ] && [ "$cpv" != "$cv" ]; then a1=1; fi
  if [ "$cpV_rc" -eq 0 ] && [ -n "$cpV" ] && [[ "$cpV" != *fakebin* ]] && [[ "$cpV" != *FAKE_UNAME_MARKER* ]]; then a2=1; fi
  if [ "$tp_rc" -eq 0 ] && [ "$tP_rc" -eq 0 ] && [ "$tp" = "$cv" ] && [ "$tP" = "$cv" ] && [[ "$tp" == *fakebin* ]]; then a3=1; fi
  a4=0
  if [ "$dd_rc" -eq 0 ] && [ "$dd" != 'FAKE_UNAME_MARKER' ] && [ -n "$dd" ]; then a4=1; fi
  printf '%s %s %s %s\n' "$a1" "$a2" "$a3" "$a4"
) )
read -r b_dash_pv b_dash_pV b_type_path_uses_cur b_dashdash <<< "$g_look"

b_child_env=$( (
  export PATH="$tmp/fakebin:$orig_path"
  env_out=$(command -p env 2>"$tmp/e_env"); env_rc=$?
  r=0
  if [ "$env_rc" -eq 0 ] && [ -n "$env_out" ] && [[ "$env_out" == *"$tmp/fakebin"* ]]; then r=1; fi
  printf '%s' "$r"
) )

g_blt=$( (
  export PATH="$tmp/empty_bin"
  bp=$(command -p printf 'AB:%s\n' hi 2>"$tmp/e_bp"); bp_rc=$?
  bt=$(command -p type -t command 2>"$tmp/e_bt"); bt_rc=$?
  bt2=$(command -p type -t printf 2>"$tmp/e_bt2"); bt2_rc=$?
  bc=$(command -p printf '%s' plain 2>"$tmp/e_bc"); bc_rc=$?
  u1=0; u2=0
  if [ "$bp" = 'AB:hi' ] && [ "$bp_rc" -eq 0 ] && [ "$bt" = 'builtin' ] && [ "$bt_rc" -eq 0 ] && [ "$bt2" = 'builtin' ] && [ "$bt2_rc" -eq 0 ]; then u1=1; fi
  if [ "$bc" = 'plain' ] && [ "$bc_rc" -eq 0 ]; then u2=1; fi
  printf '%s %s\n' "$u1" "$u2"
) )
read -r b_blt_combo b_blt_arg <<< "$g_blt"

g_cust=$( (
  export PATH="$tmp/fakebin:$orig_path"
  dt_custom_tool_77() { printf 'FUNC_CUSTOM_MARKER\n'; }
  c_fn=$(dt_custom_tool_77); c_fn_rc=$?
  c_cmd=$(command dt_custom_tool_77 2>"$tmp/e_cc"); c_cmd_rc=$?
  command -p dt_custom_tool_77 >"$tmp/o_ccp" 2>"$tmp/e_ccp"; c_cp_rc=$?
  r=0
  if [ "$c_fn" = 'FUNC_CUSTOM_MARKER' ] && [ "$c_fn_rc" -eq 0 ] && [ "$c_cmd" = 'CUSTOM_TOOL_MARKER' ] && [ "$c_cmd_rc" -eq 0 ] && [ "$c_cp_rc" -ne 0 ] && [ -s "$tmp/e_ccp" ] && [ ! -s "$tmp/o_ccp" ]; then r=1; fi
  printf '%s' "$r"
) )
b_cust_override=$g_cust

b_repeat=$( (
  export PATH="$tmp/fakebin:$orig_path"
  uname() { printf 'FUNC_UNAME_MARKER\n'; }
  r1=$(command -p uname 2>"$tmp/e_r1"); r1rc=$?
  r2=$(command -p uname 2>"$tmp/e_r2"); r2rc=$?
  ok=0
  if [ "$r1rc" -eq 0 ] && [ "$r2rc" -eq 0 ] && [ -n "$r1" ] && [ "$r1" = "$r2" ] && [ "$r1" != 'FAKE_UNAME_MARKER' ] && [ "$r1" != 'FUNC_UNAME_MARKER' ]; then ok=1; fi
  printf '%s' "$ok"
) )

b_outer=0
if [ "$PATH" = "$orig_path" ] && [ "$(type -t command)" = 'builtin' ] && [ "$(type -t uname)" != 'function' ] && [ "$(type -t dt_custom_tool_77)" != 'function' ]; then
  b_outer=1
fi

vals="$b_dash_pv $b_dash_pV $b_type_path_uses_cur $b_dashdash $b_child_env $b_blt_combo $b_blt_arg $b_cust_override $b_repeat $b_outer"
if [ "$vals" != '1 1 1 1 1 1 1 1 1 1' ]; then
  printf 'failed adv flags: %s\n' "$vals" >&2
  exit 1
fi
printf '%s=true\n' command_pv_ignores_fake_path
printf '%s=true\n' command_big_v_describes_real_uname
printf '%s=true\n' type_path_variants_use_cur_path
printf '%s=true\n' command_p_dashdash_still_default_path
printf '%s=true\n' command_p_child_still_inherits_path_env
printf '%s=true\n' command_p_builtins_work_empty_path
printf '%s=true\n' command_p_printf_forwards_args_cleanly
printf '%s=true\n' custom_tool_fn_and_file_vs_command_p
printf '%s=true\n' repeated_command_p_output_stable_identical
printf '%s=true\n' adv_outer_shell_path_and_funcs_clean
exit 0
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
command_pv_ignores_fake_path=true
command_big_v_describes_real_uname=true
type_path_variants_use_cur_path=true
command_p_dashdash_still_default_path=true
command_p_child_still_inherits_path_env=true
command_p_builtins_work_empty_path=true
command_p_printf_forwards_args_cleanly=true
custom_tool_fn_and_file_vs_command_p=true
repeated_command_p_output_stable_identical=true
adv_outer_shell_path_and_funcs_clean=true
```

前三行把 `-p` 与路径查询选项以及 `type` 家族的关系彻底理清。`command_pv_ignores_fake_path=true` 在 fakebin 前置的子 shell 中同时运行 `command -v uname` 和 `command -pv uname`：前者返回路径（脚本断言与后者不同且返回码为 0），后者退出码为 `0`、输出非空且路径字符串与前者不相等——说明 `-p` 与 `-v`（只查路径不执行）组合时同样按默认 PATH 定位，得到的是系统真实 `uname` 路径而不是 fakebin 里的路径。`command_big_v_describes_real_uname=true` 测试大写 `-V`（`command -pV uname`，打印详细说明文字而不是纯路径），断言返回码为 `0`、输出非空、既不含 `fakebin` 子串也不含假标记字符串：`-p` 对 `-V` 描述模式一样生效。`type_path_variants_use_cur_path=true` 则是防混淆警示：`type -p uname`（`type` 的小写 `-p` 选项）和 `type -P uname` 与 `command -v uname` 三者在污染 PATH 下字符串完全相等、都指向包含 `fakebin` 的路径！`type` 的 `-p` 是「按外部路径打印/强制路径查找」的意思，跟 `command -p` 的「用默认 PATH 执行」完全是两个不同命令各自定义的选项字母，跨内建命令照抄短选项名最容易踩这种坑。`command_p_dashdash_still_default_path=true` 补上选项解析习惯写法：`command -p -- uname` 加上结束选项标记 `--` 后依然返回码为 `0`、输出非空且不等于假标记，`--` 不会吞掉前面的 `-p` 语义，写可传入外部命令名参数的封装函数时很管用。

第五行 `command_p_child_still_inherits_path_env=true` 是理解安全边界最关键的一条实测。脚本在子 shell 把 `PATH` 前置 fakebin 后把 `$(command -p env)` 的结果存进 `env_out` 变量，然后只用 Bash 内建条件 `[[ ... == *...* ]]` 做模式匹配：断言 `command -p env` 返回码为 `0`、输出非空，且输出文本里包含临时假目录路径子串——结果为真。这直接证明：`-p` 只影响当前这一下可执行文件在哪里被找到，`/usr/bin/env` 本身确实是从默认路径找到并启动的，但它启动后从父 shell 继承来的 `PATH` 环境变量依然是那个包含 fakebin 的污染值！如果 `env` 换成另一个自己会再去 `PATH` 里找插件或子程序的系统工具，那些下游子进程就可能执行到假目录里的程序。所以 `-p` 是「单次命令定位保护」，不是「进程树环境净化」。这里检测环境变量内容的手法本身也值得写脚本的人借鉴：拿到 `env` 输出后直接放进 Bash 内建的 `[[` 双括号模式匹配里判断子串是否存在，而不是把输出管给外部 `grep`——一是避免在当前测试 PATH 下调用外部过滤工具引入额外依赖，二是避免向 stdout 多打印一行匹配内容污染输出格式。整个过程纯内建完成，外面只看得到最终的布尔标记行。

第六、七两行检验内建命令与参数转发。`command_p_builtins_work_empty_path=true` 在 `PATH` 被设为完全空目录的子 shell 里调用 `command -p printf` 打印带参数格式串得到精确 `'AB:hi'`，同时 `command -p type -t command` 和 `command -p type -t printf` 都返回字符串 `'builtin'` 且返回码全为 `0`。说明 `command -p` 对 shell 内建命令不会傻乎乎地只去外部目录找文件然后报找不到——内建由 shell 自身提供，默认路径规则只管外部命令文件查找，这也保证了你在受限 PATH 下依然能用 `command -p` 调内建工具自救。`command_p_printf_forwards_args_cleanly=true` 继续在同一个空 PATH 子 shell 里运行 `command -p printf` 加格式串与 `'plain'` 参数，输出精确等于 `'plain'` 且退出码为 `0`，证明 `-p` 消费完自己的选项语义后，后面的命令名和命令参数都原样传给目标命令，不会吞参数也不会把参数错当 PATH 选项。

最后三行做合成压力与收尾洁净度检查。`custom_tool_fn_and_file_vs_command_p=true` 同时定义输出 `'FUNC_CUSTOM_MARKER'` 的 `dt_custom_tool_77` 函数和 fakebin 里输出 `'CUSTOM_TOOL_MARKER'` 的同名文件：普通直接调用输出函数标记（返回码 0），`command dt_custom_tool_77` 跳过函数拿到假文件标记（返回码 0），而 `command -p dt_custom_tool_77` 返回码非零、stderr 文件非空且 stdout 文件为空。这一行把 basic 里的两个场景叠在一起证明了「函数层、当前 PATH 层、默认 PATH 层」三层定位互不兜底：前两层都有的工具只要不在第三层默认路径里，`command -p` 照样坚定地报找不到。`repeated_command_p_output_stable_identical=true` 在函数与假文件都存在的子 shell 里连续执行两次 `command -p uname` 并分别记录返回码与标准输出，断言两次返回码都为 `0`、两次输出非空且彼此字符串完全相等、且都不是函数或假文件标记——既证明了默认路径解析结果稳定可重复，又再次示范了不硬编码平台特定 `uname` 文本的跨端断言写法。`adv_outer_shell_path_and_funcs_clean=true` 最后检查外层主 shell 的 `PATH` 与初始 `orig_path` 完全一致，`command` 仍是内建，且 `uname` 与 `dt_custom_tool_77` 两个名字在外层 `type -t` 结果里都不是 `'function'`，证明本组所有 `export`、函数定义、外部失败命令调用都被干净地关在子 shell 与 `"$tmp/..."` 文件重定向里，外层脚本自身 `stderr` 保持严格为空。

## 注意事项与适用边界

- `command -p` 只保证在系统默认标准路径里找标准工具；项目私有脚本或本地依赖目录里的可执行文件用它调用会返回非零退出码。
- 把 `PATH` 改成空目录或污染值的实验块必须放进子 shell，且块内只用 `[`、`printf`、`type`、`command` 等内建命令，外部清理由恢复 PATH 后的外层 `trap` 执行。
- `command -p` 只改变当前命令可执行文件的查找路径，不会把干净的 `PATH` 写进子进程环境变量；被调工具内部再按 PATH 启动子工具时仍可能受污染。
- `type -p` 里的 `-p` 与 `command -p` 里的 `-p` 含义不同：前者仍按当前 PATH 查路径，后者才是忽略当前 PATH 改用默认路径执行。

