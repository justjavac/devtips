---
title: Bash here-doc 与 here-string：定界符引号、TAB 剥离规则与末尾换行字节实测
slug: bash-heredoc-quoted-unquoted-herestring-newline
summary: 实测 Bash heredoc 引号定界符、TAB 剥离与 here-string 换行。
category: terminal-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-09-29'
publishedAt: '2026-09-29'
tags:
- bash
- heredoc
- here-string
- shell
---

Bash 的 here-doc（`<<`、`<<-`）与 here-string（`<<<`）都是 shell 自己的重定向语法，在 Windows 下跑 Bash 脚本最常见的来源就是 Git for Windows 自带的 Git Bash（MSYS 环境，随附 `git` 工具一起安装），这也是本篇 `tools` 标为 `git` 的原因：所有测试只用 Bash 的重定向与内建命令（内建 `read`、`printf`、`set`、`shopt`）以及 coreutils 的 `cat`、`wc`、`grep`、`cmp`、`timeout` 观测字节数与退出码，完全不调用任何 git 子命令。

本机在 Cygwin Bash 5.3.20 与 Git Bash 5.2.26（MSYS）两套环境里做了逐项复核，两组非 CRLF 测试的行为完全一致。未加引号的 `<<EOF` 会展开 `$var`、`$(...)`、反引号命令替换和 `$((...))` 算术，但反斜杠的规则和双引号里类似又不完全一样：`\$` 变成字面 `$`、`\\` 变成单个反斜杠，而 `\n` 这种反斜杠加普通字母的组合原样保留两个字符（绝不是换行符），只有反斜杠紧跟换行才做行连接。把定界符任意一部分加上引号或用反斜杠转义（包括 `'EOF'`、`"EOF"`、`\EOF`、部分引号 `'E'O'F'`）都会让定界符词变成同一个 `EOF` 但彻底关闭正文的参数、命令和算术展开。

`<<-` 只剥离行首连续的 TAB 制表符（0x09），绝不剥离空格——只要行首第一个是空格，连后面的 TAB 也不会被剥掉（例如「空格加 TAB 开头」的行原封不动保留空格和 TAB）。定界符行本身也按同样规则剥 TAB，但剥完后的内容必须和定界符词一字不差：带尾空格、带多余单词、或前面带空格的行都不会被当作终止符。最坑的是终止符一直不出现、读到脚本文件末尾时：Bash 只在 stderr 打一条 `here-document ... delimited by end-of-file` 警告，退出码依然是 0，连 `bash -n` 语法检查也返回 0，未闭合段后面的命令行会被整段吞进正文而不执行。

here-string（`<<<`）则有一个极易被忽视的字节规则：它会在展开后的词末尾固定追加一个换行符——变量本身已带换行时输出里就会有两个换行（实测 `"abc"` 是 4 字节、末尾带换行的 `"abc\n"` 经 `<<<` 输出变成 5 字节、空字符串变成 1 字节）。它只做波浪号展开、参数/命令/算术展开和引号去除，不做文件名通配展开（目录里放着文件时 `<<< *` 输出的仍然是星号本身加换行）。

## 操作与核心参数

下面这段核心代码把当前工作目录切到自动清理的临时目录里，分别用普通 here-doc、单引号 here-doc、`<<-` TAB 剥离、`<<` 带前导空格的「假终止符」内层脚本以及 here-string 生成文件，再用 `wc -c` 统计精确字节数并与预期值对比，最后输出 `failed_assertions` 计数为 0 并以退出码 0 结束。

源码里不含任何字面 TAB 字符：测试 `<<-` 的内层脚本是用 `printf` 格式串里的 `\t` 转义序列在运行时生成真实 TAB 字节，展示内层结果时再把 TAB 替换为可读标记 `<TAB>` 打印。所有内层 `bash` 调用的 stderr 都被重定向进临时文件（例如缺定界符警告专门写入 `missing_stderr.txt` 再 grep 检查），因此外层脚本 stderr 保证为空。把代码保存为 `heredoc_demo.sh`，用 `bash heredoc_demo.sh` 即可运行（在 Git Bash 5.2 与 Cygwin Bash 5.3 下实测输出一致）。

```bash
#!/usr/bin/env bash
set -u
WORK=$(mktemp -d) || exit 1
trap 'rm -rf "$WORK"' EXIT
cd "$WORK" || exit 1

fails=0
expect_eq() {
    local label="$1" got="$2" want="$3"
    if [[ "$got" == "$want" ]]; then
        printf '%s=%s\n' "$label" "$got"
    else
        printf '%s=%s (expected %s)\n' "$label" "$got" "$want"
        fails=$((fails + 1))
    fi
}

var="hello"
cat <<EOF > u.txt
v=$var
n=\n
bs=\\end
esc=\$var
cmd=$(printf 'CMD')
EOF
cat <<'EOF' > q.txt
v=$var
n=\n
bs=\\end
esc=\$var
cmd=$(printf 'CMD')
EOF

expect_eq "unquoted_bytes" "$(wc -c < u.txt)" "38"
expect_eq "quoted_bytes" "$(wc -c < q.txt)" "51"
printf 'unquoted escaped n line = '
grep 'n=' u.txt | cat
printf 'quoted literal dollar line = '
grep 'v=' q.txt | cat

# Build inner script with real TAB bytes via printf; outer script contains only ASCII backslash-t
printf '#!/usr/bin/env bash\ncat <<-EOF > dash.txt\n\t\tline1\n \tline2_space_tab\n\tEOF\nprintf OK > dash_after.txt\n' > dash_inner.sh
bash dash_inner.sh > dash_stdout.txt 2> dash_stderr.txt
printf 'dash_tab_block_begin (TAB shown as <TAB>)\n'
while IFS= read -r ln; do
    printf '  %s\n' "${ln//$'\t'/<TAB>}"
done < dash.txt
printf 'dash_tab_block_end\n'
expect_eq "dash_after_file" "$(cat dash_after.txt)" "OK"
expect_eq "dash_stderr_bytes" "$(wc -c < dash_stderr.txt)" "0"

# Leading space before delimiter on plain <<EOF: not terminator, read to file EOF, rc=0 and warning on stderr
printf 'cat <<EOF > missing_body.txt\nbody_line\n  EOF\necho NEVER_RUN > marker.txt\n' > missing_inner.sh
timeout 5 bash missing_inner.sh > missing_stdout.txt 2> missing_stderr.txt
rc_miss=$?
expect_eq "missing_delim_inner_rc" "$rc_miss" "0"
expect_eq "missing_delim_body_lines" "$(wc -l < missing_body.txt)" "3"
if [[ -e marker.txt ]]; then after_ran=yes; else after_ran=no; fi
expect_eq "missing_delim_after_line_executed" "$after_ran" "no"
if grep -q 'delimited by end-of-file' missing_stderr.txt; then warn_seen=yes; else warn_seen=no; fi
expect_eq "missing_delim_warning_seen_on_stderr" "$warn_seen" "yes"

# Here-string appends one newline in all cases; command substitution strips trailing newlines first
v_abc='abc'
printf -v v_nl 'abc\n'
cat <<< "$v_abc" > hs1.bin
cat <<< "$v_nl" > hs2.bin
cat <<< '' > hs3.bin
cat <<< "$(printf 'abc\n\n')" > hs4.bin
expect_eq "herestring_plain_abc_bytes" "$(wc -c < hs1.bin)" "4"
expect_eq "herestring_already_nl_bytes" "$(wc -c < hs2.bin)" "5"
expect_eq "herestring_empty_str_bytes" "$(wc -c < hs3.bin)" "1"
expect_eq "herestring_cmdsub_bytes" "$(wc -c < hs4.bin)" "4"

# Here-string quote removal and no pathname expansion
mkdir gdir
touch gdir/afile gdir/bfile
( cd gdir && cat <<< '$v_abc' > ../hs_quote.bin && cat <<< * > ../hs_star.bin )
expect_eq "herestring_single_quoted_var" "$(cat hs_quote.bin)" '$v_abc'
expect_eq "herestring_star_no_glob" "$(cat hs_star.bin)" '*'

# here-string read runs in current shell; pipeline read runs in subshell
IFS= read -r cur_val <<< "current_shell_ok"
printf 'pipe_val\n' | IFS= read -r pipe_val
expect_eq "read_herestring_sets_var" "$cur_val" "current_shell_ok"
expect_eq "read_pipeline_var_stays_empty" "${pipe_val:-EMPTY}" "EMPTY"

printf 'failed_assertions=%s\n' "$fails"
if [[ "$fails" -eq 0 ]]; then exit 0; else exit 1; fi
```

| 典型用途与避坑点 | 本机实测展开与字节规则 | 典型用途与避坑点 |
|---|---|---|
| `<<EOF` 未加引号的定界符形式 | 展开 `$var`、`$(...)`、反引号和算术；`\$` 变 `$`，`\n` 保留为两个字符；反斜杠加换行做行连接 | 需要嵌入变量的小模板可用；正文中出现的 `$` 记得转义或用单引号定界符 |
| `<<'EOF'` 引号定界符 | 正文完全不做展开，`\$` 保留反斜杠加美元符两个字符，反斜杠加换行也不拼接 | 写安装脚本模板、配置样例或含 `$` 的代码片段时优先用引号定界符 |
| `<<-EOF` 带减号的变体形式 | 仅剥离每行和定界符行最前面的连续 TAB，空格开头的行连后面的 TAB 也不剥 | 缩进脚本正文用 TAB 对齐并配合 `<<-`，注意编辑器别把 TAB 自动转成空格 |
| `<<<` here-string | 对词做波浪号/参数/命令/算术展开与引号去除，不做通配展开，末尾固定追加一个 `\n` | 给内建 `read` 或单行命令喂一行输入最方便；比对字节时注意末尾多一个换行 |
| here-doc 定界符终止行的精确匹配规则 | 终止行除前导 TAB（仅 `<<-`）外必须与定界符词完全相同；尾空格、多余单词、前导空格都不算终止 | 关闭编辑器自动在行尾加空格的习惯；缺失终止符时退出码仍为 0，必须查 stderr 警告 |
| 命令替换里的 here-doc | `$(cat <<EOF ...)` 先执行 here-doc 输出，再由命令替换剥掉末尾所有换行符；子 shell 变量改动不外传 | 把多行文本收进变量时知道末尾换行会被 `$()` 剥掉，与 `<<<` 的加换行方向正好相反 |

## 自动生成的脚本模板吞掉后续命令与多出的空行导致解析错位

你在写一个用 Bash 生成部署脚本或配置文件的脚手架工具：脚本里用 here-doc 把一段模板写进输出文件，模板里既有需要替换的变量 `$NAME`，又有目标程序自己语法里的 `$` 和 `\n` 字符串；写完之后接着在脚本后面写几行校验命令，跑完以后用 `read` 或 `wc -l` 检查生成结果。这个场景里 Bash here-doc 的三类「静默不报错」行为最要命，因为它们不抛非零退出码，只让产物悄悄变形。

第一类事故是「定界符前多了两个空格，后面十几行 shell 命令全被写进了配置模板，而且脚本最后还返回退出码 0」。假设你为了让 here-doc 看起来对齐美观，写成了 `cat <<EOF` 然后终止行写成两个空格加 `EOF`：本机实测 Bash 根本不把 `  EOF` 当终止符，于是一路读到脚本文件末尾，把终止符文字本身和后面原本要执行的 `echo ...` 命令行全部当成正文喂给 `cat`；脚本 stderr 出现一条 `warning: here-document at line 1 delimited by end-of-file (wanted 'EOF')`，但脚本退出码是 **0**，`bash -n` 语法检查退出码也是 **0**。后续真正想跑的配置校验根本没执行。在 Windows 上还有一个同源坑：脚本文件保存为 CRLF（CR+LF 换行）时，本机实测 Cygwin Bash 5.3 会把 `\r` 留在定界符行里导致 `EOF` 匹配失败（正文里的 `\r` 也原样保留，stderr 打警告但退出码为 0），而 Git Bash 5.2（MSYS）会在读取脚本输入时剥掉 `\r` 所以能正常闭合——同一份 CRLF 脚本在不同 Windows Bash 发行版上结果完全不同，跨环境工具脚本统一存 LF 换行最稳妥。

第二类事故出在 `<<-` 与编辑器「自动把 TAB 转空格」的组合上。你在源码里看到每行前面都有缩进，以为 `<<-EOF` 会去掉缩进，实测它只剥行首 TAB：如果编辑器把前导 TAB 存成了 4 个空格，Bash 一个字符都不会剥，正文里留下完整的缩进空格；更隐蔽的是「一个空格后面跟一个 TAB」的行，第一个字符是空格，TAB 剥离循环在第 0 个字符就停下，结果是这一行的空格和 TAB 一起原样保留（实测输出里该行的字节原封不动）。此外定界符行末尾多一个空格也会让终止符失效——即便是 `<<-EOF`，行首 TAB 剥完后剩下的 `EOF ` 因为多了尾空格同样不匹配。

第三类问题是 here-string 的字节边界与通配直觉。很多人用 `cat <<< "$content" | wc -c` 或循环读行去核对上游字节数，发现每段末尾总是多出一个空行：原因是 `<<<` 无条件在末尾追加一个换行，哪怕变量末尾已经有换行符也不合并（实测末尾带一个换行的 3 字符文本经 `<<<` 输出变成 5 字节，换行数变成 2 行）。反之如果改用 `$(...)` 命令替换包一层再交给 `<<<`，`$(...)` 会先把末尾所有换行剥光，最后只剩 here-string 自己加的那一个换行（实测恢复成 4 字节）。另外别以为 `<<<` 没加引号就会展开通配符——在放着多个文件的目录里执行 `cat <<< *`，标准输入里收到的依然是字面星号加换行（2 字节），它根本不做文件名展开。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
#!/usr/bin/env bash

WORK=$(mktemp -d) || exit 1
keys=()

run_check() {
    local name="$1" fn="$2"
    keys+=("$name")
    if ( "$fn" ) >/dev/null 2>&1; then
        printf '%s=true\n' "$name"
    else
        printf '%s=false\n' "$name"
    fi
}

c_unquoted_expands_and_keeps_literal_backslash_rules() {
    local d="$WORK/b1"
    mkdir "$d"
    local var='hello world'
    cat <<EOF > "$d/out.bin"
var=$var
cmd=$(printf 'C')
bt=`printf 'B'`
esc_dollar=\$var
esc_bs=\\end
esc_n=\n
esc_tick=\`x\`
esc_other=\a\q
EOF
    cat <<'EOF' > "$d/exp.bin"
var=hello world
cmd=C
bt=B
esc_dollar=$var
esc_bs=\end
esc_n=\n
esc_tick=`x`
esc_other=\a\q
EOF
    cmp -s "$d/out.bin" "$d/exp.bin"
    local ok=$?
    local bc
    bc=$(wc -c < "$d/out.bin")
    rm -rf "$d"
    [[ $ok -eq 0 && "$bc" -eq 92 ]]
}

c_quoted_delimiter_blocks_expansion_and_side_effects() {
    local d="$WORK/b2"
    mkdir "$d"
    ( cd "$d" && var='secret_val' && cat <<'EOF' > quoted.bin
v=$var
c=$(printf BAD > pwned_q)
b=`printf BAD2 > pwned_qb`
d=\$var
e=\n
EOF
    )
    ( cd "$d" && cat <<'EOF' > exp.bin
v=$var
c=$(printf BAD > pwned_q)
b=`printf BAD2 > pwned_qb`
d=\$var
e=\n
EOF
    )
    ( cd "$d" && cat <<EOF > unq.bin
c=$(printf RAN > pwned_u; printf OK)
EOF
    )
    local qcmp ucmp qsize
    cmp -s "$d/quoted.bin" "$d/exp.bin"; qcmp=$?
    printf 'c=OK\n' > "$d/unq_exp.bin"
    cmp -s "$d/unq.bin" "$d/unq_exp.bin"; ucmp=$?
    qsize=$(wc -c < "$d/quoted.bin")
    local missing_q=0
    if [[ -e "$d/pwned_q" || -e "$d/pwned_qb" ]]; then missing_q=1; fi
    rm -rf "$d"
    [[ $qcmp -eq 0 && $ucmp -eq 0 && $missing_q -eq 0 && "$qsize" -eq 73 ]]
}

c_partial_double_and_backslash_quoted_delimiters_all_literal() {
    local d="$WORK/b3"
    mkdir "$d"
    local var='SHOULD_NOT_EXPAND'
    ( cd "$d" && cat <<'E'O'F' > p1
v=$var n=\n
EOF
    cat <<"EOF" > p2
v=$var n=\n
EOF
    cat <<\EOF > p3
v=$var n=\n
EOF
    )
    ( cd "$d" && cat <<'EOF' > exp
v=$var n=\n
EOF
    )
    cmp -s "$d/p1" "$d/exp" && cmp -s "$d/p2" "$d/exp" && cmp -s "$d/p3" "$d/exp"
    local ok=$?
    rm -rf "$d"
    [[ $ok -eq 0 ]]
}

c_backslash_newline_continuation_unquoted_only() {
    local d="$WORK/b4"
    mkdir "$d"
    cat <<EOF > "$d/u.bin"
first\
second
third\
  ind
EOF
    cat <<'EOF' > "$d/u_exp.bin"
firstsecond
third  ind
EOF
    cat <<'EOF' > "$d/q.bin"
a\
b
EOF
    cat <<'EOF' > "$d/q_exp.bin"
a\
b
EOF
    cmp -s "$d/u.bin" "$d/u_exp.bin"; local ok1=$?
    cmp -s "$d/q.bin" "$d/q_exp.bin"; local ok2=$?
    local ub qb
    ub=$(wc -c < "$d/u.bin"); qb=$(wc -c < "$d/q.bin")
    rm -rf "$d"
    [[ $ok1 -eq 0 && $ok2 -eq 0 && "$ub" -eq 23 && "$qb" -eq 5 ]]
}

c_space_indented_delimiter_not_recognized_eof_rc0_and_bash_n_rc0() {
    local d="$WORK/b5"
    mkdir "$d"
    cat <<'EOF' > "$d/inner.sh"
var=inner_val
cat <<EOF > body.out
val=$var
  EOF
echo AFTER > marker_ran.txt
EOF
    ( cd "$d" && timeout 5 bash inner.sh > run.out 2> run.err )
    local rc=$?
    ( cd "$d" && bash -n inner.sh > n.out 2> n.err )
    local rcn=$?
    printf 'val=inner_val\n  EOF\necho AFTER > marker_ran.txt\n' > "$d/exp.out"
    cmp -s "$d/body.out" "$d/exp.out"
    local cmp_ok=$?
    local no_marker=0
    [[ ! -e "$d/marker_ran.txt" ]] && no_marker=1
    local w1=0 w2=0
    grep -q 'delimited by end-of-file' "$d/run.err" && w1=1
    grep -q 'delimited by end-of-file' "$d/n.err" && w2=1
    rm -rf "$d"
    [[ $rc -eq 0 && $rcn -eq 0 && $cmp_ok -eq 0 && $no_marker -eq 1 && $w1 -eq 1 && $w2 -eq 1 ]]
}

c_dash_tab_strips_only_leading_tabs_not_spaces() {
    local d="$WORK/b6"
    mkdir "$d"
    printf '#!/usr/bin/env bash\ncat <<-EOF > dash_tab.bin\n\t\tline1\n \tline2_sp_tab\n\t\t \tline4_mix\n\tline5\n\tEOF\nprintf AFTER > after.txt\n' > "$d/dash_inner.sh"
    ( cd "$d" && bash dash_inner.sh > run.out 2> run.err )
    local rc=$?
    printf 'line1\n \tline2_sp_tab\n \tline4_mix\nline5\n' > "$d/exp.bin"
    cmp -s "$d/dash_tab.bin" "$d/exp.bin"
    local cmp_ok=$?
    local after_txt
    after_txt=$(<"$d/after.txt")
    local after_len
    after_len=$(wc -c < "$d/after.txt")
    local err_clean=0
    [[ ! -s "$d/run.err" ]] && err_clean=1
    rm -rf "$d"
    [[ $rc -eq 0 && $cmp_ok -eq 0 && "$after_txt" == 'AFTER' && "$after_len" -eq 5 && $err_clean -eq 1 ]]
}

c_dash_tab_space_before_eof_or_trailing_space_eof_not_delimiter() {
    local d="$WORK/b7"
    mkdir "$d"
    printf '#!/usr/bin/env bash\ncat <<-EOF > a.bin\n\tbody\n \tEOF\nafter_line\n\tEOF\nprintf "END_A" > end_a.txt\n' > "$d/a.sh"
    ( cd "$d" && bash a.sh > a.stdout 2> a.err )
    local rc1=$?
    printf 'body\n \tEOF\nafter_line\n' > "$d/a_exp.bin"
    cmp -s "$d/a.bin" "$d/a_exp.bin"
    local cmp1=$?

    printf '#!/usr/bin/env bash\ncat <<-EOF > b.bin\n\tbody2\n\tEOF \n\tEOF\n' > "$d/b.sh"
    ( cd "$d" && bash b.sh > b.stdout 2> b.err )
    local rc2=$?
    printf 'body2\nEOF \n' > "$d/b_exp.bin"
    cmp -s "$d/b.bin" "$d/b_exp.bin"
    local cmp2=$?

    local clean_err=0
    if [[ ! -s "$d/a.err" && ! -s "$d/b.err" && -f "$d/end_a.txt" ]]; then clean_err=1; fi
    rm -rf "$d"
    [[ $rc1 -eq 0 && $rc2 -eq 0 && $cmp1 -eq 0 && $cmp2 -eq 0 && $clean_err -eq 1 ]]
}

c_herestring_always_appends_newline_byte_counts() {
    local d="$WORK/b8"
    mkdir "$d"
    local v='abc' vn
    printf -v vn 'abc\n'
    cat <<< "$v" > "$d/h1"
    cat <<< "$vn" > "$d/h2"
    cat <<< '' > "$d/h3"
    cat <<< "$(printf 'abc\n\n')" > "$d/h4"
    local c1 c2 c3 c4 l2
    c1=$(wc -c < "$d/h1"); c2=$(wc -c < "$d/h2"); c3=$(wc -c < "$d/h3"); c4=$(wc -c < "$d/h4")
    l2=$(wc -l < "$d/h2")
    printf 'abc\n\n' > "$d/exp2"
    cmp -s "$d/h2" "$d/exp2"
    local cmp_ok=$?
    rm -rf "$d"
    [[ "$c1" -eq 4 && "$c2" -eq 5 && "$c3" -eq 1 && "$c4" -eq 4 && "$l2" -eq 2 && $cmp_ok -eq 0 ]]
}

c_herestring_quote_removal_and_no_glob_expansion() {
    local d="$WORK/b9"
    mkdir -p "$d/g"
    touch "$d/g/alpha" "$d/g/beta"
    ( cd "$d/g" && local var='hello world' var2='*' && cat <<< "$var" > ../o1 && cat <<< '$var' > ../o2 && cat <<< \$var > ../o3 && cat <<< $var > ../o4 && cat <<< * > ../o5 && cat <<< *.txt > ../o6 && cat <<< $var2 > ../o7 && cat <<< $((6*7)) > ../o8 )
    ( cd "$d" && printf 'hello world\n' > e1 && printf '$var\n' > e2 && printf '*\n' > e3 && printf '*.txt\n' > e4 && printf '42\n' > e5 )
    cmp -s "$d/o1" "$d/e1" && cmp -s "$d/o4" "$d/e1" && cmp -s "$d/o2" "$d/e2" && cmp -s "$d/o3" "$d/e2" && cmp -s "$d/o5" "$d/e3" && cmp -s "$d/o7" "$d/e3" && cmp -s "$d/o6" "$d/e4" && cmp -s "$d/o8" "$d/e5"
    local ok=$?
    local b1 b5
    b1=$(wc -c < "$d/o1"); b5=$(wc -c < "$d/o5")
    rm -rf "$d"
    [[ $ok -eq 0 && "$b1" -eq 12 && "$b5" -eq 2 ]]
}

c_heredoc_tilde_literal_vs_herestring_tilde_and_read_r() {
    local d="$WORK/b10"
    mkdir "$d"
    cat <<EOF > "$d/hd_tilde"
~
EOF
    cat <<< ~ > "$d/hs_tilde"
    printf '%s\n' "$HOME" > "$d/home_exp"
    cmp -s "$d/hs_tilde" "$d/home_exp"
    local tilde_ok=$?
    printf '~\n' > "$d/tilde_lit_exp"
    cmp -s "$d/hd_tilde" "$d/tilde_lit_exp"
    local lit_ok=$?
    local line r1 r2
    IFS= read -r line <<< 'a  b $HOME'
    IFS= read r1 <<'EOF'
a\b
EOF
    IFS= read -r r2 <<'EOF'
a\b
EOF
    local l_len=${#line}
    rm -rf "$d"
    [[ $tilde_ok -eq 0 && $lit_ok -eq 0 && "$line" == 'a  b $HOME' && "$l_len" -eq 10 && "$r1" == 'ab' && "$r2" == 'a\b' ]]
}

run_check unquoted_heredoc_expands_vars_cmd_arith_keeps_backslash_n_literal c_unquoted_expands_and_keeps_literal_backslash_rules
run_check single_quoted_heredoc_blocks_expansion_and_command_side_effects c_quoted_delimiter_blocks_expansion_and_side_effects
run_check partial_double_backslash_quoted_delimiters_also_literal c_partial_double_and_backslash_quoted_delimiters_all_literal
run_check backslash_newline_joins_only_unquoted_heredoc c_backslash_newline_continuation_unquoted_only
run_check space_indented_delimiter_missed_reads_to_eof_rc0_and_warns c_space_indented_delimiter_not_recognized_eof_rc0_and_bash_n_rc0
run_check dash_tab_strips_leading_tabs_only_keeps_space_then_tab c_dash_tab_strips_only_leading_tabs_not_spaces
run_check dash_tab_space_or_trailing_space_delimiter_line_rejected c_dash_tab_space_before_eof_or_trailing_space_eof_not_delimiter
run_check here_string_appends_extra_newline_even_after_newline c_herestring_always_appends_newline_byte_counts
run_check here_string_quote_removal_no_glob_expansion_arithmetic_works c_herestring_quote_removal_and_no_glob_expansion
run_check heredoc_tilde_literal_herestring_tilde_expands_and_read_r c_heredoc_tilde_literal_vs_herestring_tilde_and_read_r

rm -rf "$WORK"
[[ ${#keys[@]} -eq 10 ]]
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
unquoted_heredoc_expands_vars_cmd_arith_keeps_backslash_n_literal=true
single_quoted_heredoc_blocks_expansion_and_command_side_effects=true
partial_double_backslash_quoted_delimiters_also_literal=true
backslash_newline_joins_only_unquoted_heredoc=true
space_indented_delimiter_missed_reads_to_eof_rc0_and_warns=true
dash_tab_strips_leading_tabs_only_keeps_space_then_tab=true
dash_tab_space_or_trailing_space_delimiter_line_rejected=true
here_string_appends_extra_newline_even_after_newline=true
here_string_quote_removal_no_glob_expansion_arithmetic_works=true
heredoc_tilde_literal_herestring_tilde_expands_and_read_r=true
```

![Bash here-doc 与 here-string：定界符引号、TAB 剥离规则与末尾换行字节实测 终端实测输出截图](/images/bash-heredoc-quoted-unquoted-herestring-newline-output.png)

基础脚本 10 个键全部为 true，每个键都基于临时文件的真实字节比对（`cmp` 逐字节相等加 `wc -c` 精确计数）得出，分组解释如下：

- 展开与引号定界符对比：`unquoted_heredoc_expands_vars_cmd_arith_keeps_backslash_n_literal` 用 8 行样本固定了未引号 here-doc 的全部细节——变量展开、`$(...)` 与反引号都执行、算术展开、`\$` 变美元符、`\\` 变单反斜杠、`\n` 保持两个字符原样输出，总字节数为 92；`single_quoted_heredoc_blocks_expansion_and_command_side_effects` 验证单引号定界符下 `\$var` 连反斜杠一起保留、`\n` 原样不动，并用标记文件证明正文里的 `$(printf ... > 标记文件)` 根本没有执行（标记文件不存在），而未加引号的对照组确实执行了副作用命令并生成标记文件；`partial_double_backslash_quoted_delimiters_also_literal` 把定界符写法换成部分引号 `'E'O'F'`、双引号 `"EOF"` 和反斜杠转义 `\EOF` 三种，输出与单引号完全一致（全部字面不展开），证明只要定界符词含任何引号去除痕迹就会关闭展开。
- 行连接与终止符匹配：`backslash_newline_joins_only_unquoted_heredoc` 对照未引号时 `first` 行尾反斜杠拼上 `second`（连同 `third` 和下一行前导两空格拼成指定结果，23 字节）与引号定界符下反斜杠和换行原样保留（5 字节）的差别；`space_indented_delimiter_missed_reads_to_eof_rc0_and_warns` 生成内层脚本把终止行写成 `  EOF`，确认内层 `timeout 5 bash` 很快返回（没有卡死等 stdin，因为 here-doc 从脚本文件读）、退出码为 0、输出正文正好是后续三行原文（与 `printf` 生成的预期文件字节一致）、`echo` 命令未执行且 stderr 和 `bash -n` 的 stderr 都含有定界文件结束警告；`dash_tab_strips_leading_tabs_only_keeps_space_then_tab` 用 `printf` 生成的真实 TAB 内层脚本验证：两个 TAB 前缀剥光、空格加 TAB 前缀保留两个字符、两个 TAB 加空格加 TAB 前缀只剥前两个 TAB（输出保留「空格加 TAB」），随后带 TAB 的终止行正确闭合且后续命令正常执行、stderr 大小为 0；`dash_tab_space_or_trailing_space_delimiter_line_rejected` 进一步分别测「空格加 TAB 加 EOF」与「TAB 加 EOF 加尾空格」两种定界符假终止行都未被提前截断，直到后面干净的 TAB 终止行才闭合。
- here-string 字节数与 `read`：`here_string_appends_extra_newline_even_after_newline`用 `wc -c` 逐一固定 4、5、1、4 四种字节数，证明变量自带换行时 `<<<` 仍多加一个换行（`wc -l` 为 2），而经 `$()` 命令替换后末尾换行已被剥光只剩 4 字节；`here_string_quote_removal_no_glob_expansion_arithmetic_works` 在有 `alpha`、`beta` 文件的目录里测了引号、转义美元符、未引号变量、裸星号与 `*.txt`，确认引号去除正常、算术展开为 42，但通配符一律输出字面星号加换行（2 字节）；`heredoc_tilde_literal_herestring_tilde_expands_and_read_r` 对照 here-doc 里的 `~` 不展开（2 字节）而 `<<< ~` 做波浪号展开（与 `$HOME` 加换行逐字节相同），并验证 `read -r`（同时把 `IFS` 置空） 在 here-string 上保留双空格与字面 `$HOME`（长度 10），普通 `read` 不加 `-r` 时把 `\` 当转义符吃掉而 `read -r` 保留反斜杠。

## 常见报错与排查对照

here-doc 和 here-string 的大部分坑都不抛非零退出码，而是体现在「正文里多了几行」「少了行首 TAB」或「末尾多一个换行」。排查时建议先把重定向输出落盘，再用 `wc -c` 和字节级比对确认真实内容：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 脚本返回退出码 0，但生成文件里混进了后面的命令行文本 | 定界符行前有空格、尾空格或多余单词未被识别为终止符，Bash 一直读到文件末尾并只在 stderr 警告 | 用 `bash 脚本路径 2>错误日志` 显式捕获 stderr 并检查是否含 `delimited by end-of-file`，不要只看退出码 |
| 用了 `<<-` 但缩进没有去掉 | 缩进字符被编辑器保存成了空格，或首字符是空格后跟 TAB（剥离规则只认行首连续 TAB） | 在编辑器中确认 `<<-` 块使用真实 TAB 缩进；若必须用空格对齐请改用普通 `<<` 自己控制缩进 |
| here-doc 里的 `\n` 没有变成换行而是打印出反斜杠加字母 | 未引号 here-doc 的反斜杠转义只处理 `$`、反引号、反斜杠本身与换行，字母前的反斜杠原样保留 | 想要真实换行直接换行书写；想显式生成换行字节请用 `printf` 格式串解释转义 |
| 用 `<<<` 给命令输入后行数比预期多一行 | here-string 总是在末尾追加换行；若变量本身已带换行就会输出两个换行符 | 若只需要单行文本可用 `printf "%s" "$var"` 管道输入，或用 `read -r` 配合 `IFS` 置空读取 `line` 读取去掉行尾换行 |
| `cat <<< *` 没有展开成当前目录文件名 | here-string 展开词时不做文件名通配扩展（也不做参数分词），与直接命令行参数展开规则不同 | 需要传文件名列表时走普通参数传递或数组展开，不要把 here-string 当成参数展开器 |
| 同一份 CRLF 换行的 `.sh` 在 Git Bash 正常在 Cygwin Bash 报缺终止符警告 | Cygwin Bash 按二进制读取脚本保留 `\r` 参与定界符比较，MSYS Git Bash 读入脚本时会做 `\r` 转换剥除 | 跨 Bash 变体分发的脚本统一保存为 LF 行尾（用 `.gitattributes` 固定 .gitattributes 中将星号点 sh 规则设为 text 并固定行尾为 lf） |

## 进阶实测：多重定界符优先级、定界符不展开与当前 shell 循环变量

进阶脚本测试多组叠加或容易想当然的边界：一条命令上连续写两个 here-doc 或两个 here-string 时哪一个真正接到标准输入、定界符行带尾空格但后面还有正确终止符时 stderr 为何完全干净、`<<-` 配合带引号定界符且中间夹空格是否合法、只有 TAB 的空白行在 `<<-` 下变成什么样、定界符词里写 `$DELIM` 时到底展不展开变量，以及 `while read` 循环挂 here-doc 时计数变量留在当前 shell 而挂管道时落在子 shell 的差异。

所有需要内层 `bash` 单独执行的用例都把内层脚本生成到独立临时子目录中，并在内层脚本显式关闭 `lastpipe` 以确保管道子 shell 行为不依赖用户环境配置。所有临时目录统一在脚本末尾删除，每个检查函数都在独立子 shell 里由 `run_check` 调度，任何函数内部的目录切换或变量修改都不会泄漏到外层或其他检查。

```bash
#!/usr/bin/env bash

WORK=$(mktemp -d) || exit 1
keys=()

run_check() {
    local name="$1" fn="$2"
    keys+=("$name")
    if ( "$fn" ) >/dev/null 2>&1; then
        printf '%s=true\n' "$name"
    else
        printf '%s=false\n' "$name"
    fi
}

c_two_heredocs_and_two_herestrings_last_wins() {
    local d="$WORK/a1"
    mkdir "$d"
    cat <<'EOF' > "$d/two_hd.sh"
cat <<EOF1 <<EOF2 > out.bin
first_heredoc_body
EOF1
second_heredoc_body
EOF2
printf 'DONE' > done.txt
EOF
    ( cd "$d" && bash two_hd.sh > stdout.txt 2> stderr.txt )
    local rc=$?
    printf 'second_heredoc_body\n' > "$d/exp.out"
    cmp -s "$d/out.bin" "$d/exp.out"
    local cmp_ok=$?
    cat <<< 'first' <<< 'second' > "$d/hs_multi"
    local hs_len
    hs_len=$(wc -c < "$d/hs_multi")
    local done_ok=0
    if [[ -f "$d/done.txt" && ! -s "$d/stderr.txt" ]]; then done_ok=1; fi
    rm -rf "$d"
    [[ $rc -eq 0 && $cmp_ok -eq 0 && $done_ok -eq 1 && "$hs_len" -eq 7 ]]
}

c_trailing_space_and_extra_word_on_delimiter_lines_consumed() {
    local d="$WORK/a2"
    mkdir "$d"
    printf 'cat <<EOF > t.out\ntrailing space term\nEOF \necho AFTER\nEOF\n' > "$d/t1.sh"
    ( cd "$d" && bash t1.sh > t1.stdout 2> t1.err )
    local rc1=$?
    printf 'trailing space term\nEOF \necho AFTER\n' > "$d/t1_exp"
    cmp -s "$d/t.out" "$d/t1_exp"
    local cmp1=$?
    local t1_len
    t1_len=$(wc -c < "$d/t.out")

    cat <<'T2_OUTER_EOF' > "$d/t2.sh"
cat <<EOF > t2.out
EOF extra
body_line
EOF
printf 'T2_AFTER' > t2_after.txt
T2_OUTER_EOF
    ( cd "$d" && bash t2.sh > t2.stdout 2> t2.err )
    local rc2=$?
    printf 'EOF extra\nbody_line\n' > "$d/t2_exp"
    cmp -s "$d/t2.out" "$d/t2_exp"
    local cmp2=$?
    local clean=0
    local t2a
    t2a=$(<"$d/t2_after.txt")
    if [[ ! -s "$d/t1.err" && ! -s "$d/t2.err" && "$t2a" == 'T2_AFTER' ]]; then clean=1; fi
    rm -rf "$d"
    [[ $rc1 -eq 0 && $rc2 -eq 0 && $cmp1 -eq 0 && $cmp2 -eq 0 && "$t1_len" -eq 36 && $clean -eq 1 ]]
}

c_dash_tab_quoted_delimiter_with_space_strips_tabs_no_expand() {
    local d="$WORK/a3"
    mkdir "$d"
    printf '#!/usr/bin/env bash\nvar=INNER_SECRET\ncat <<- '\''EOF'\'' > dash_q.bin\n\t$var literal\n\t\tTAB2\n\tEOF\nprintf '\''AFTER_DQ'\'' > dash_q_after.txt\n' > "$d/dq.sh"
    ( cd "$d" && bash dq.sh > dq.stdout 2> dq.err )
    local rc=$?
    printf '$var literal\nTAB2\n' > "$d/exp.bin"
    cmp -s "$d/dash_q.bin" "$d/exp.bin"
    local cmp_ok=$?
    local aq_len after_content
    aq_len=$(wc -c < "$d/dash_q.bin")
    after_content=$(<"$d/dash_q_after.txt")
    local clean=0
    [[ ! -s "$d/dq.err" ]] && clean=1
    rm -rf "$d"
    [[ $rc -eq 0 && $cmp_ok -eq 0 && "$aq_len" -eq 18 && "$after_content" == 'AFTER_DQ' && $clean -eq 1 ]]
}

c_dash_tab_blank_tab_only_lines_vs_space_tab_lines() {
    local d="$WORK/a4"
    mkdir "$d"
    printf '#!/usr/bin/env bash\ncat <<-EOF > dash_blank.bin\n\t\t\n \t\n\tline\n\tEOF\n' > "$d/db.sh"
    ( cd "$d" && bash db.sh > db.stdout 2> db.err )
    local rc=$?
    printf '\n \t\nline\n' > "$d/exp.bin"
    cmp -s "$d/dash_blank.bin" "$d/exp.bin"
    local cmp_ok=$?
    local bl bc
    bl=$(wc -l < "$d/dash_blank.bin"); bc=$(wc -c < "$d/dash_blank.bin")
    local clean=0
    [[ ! -s "$d/db.err" ]] && clean=1
    rm -rf "$d"
    [[ $rc -eq 0 && $cmp_ok -eq 0 && "$bl" -eq 3 && "$bc" -eq 9 && $clean -eq 1 ]]
}

c_delimiter_word_not_parameter_expanded_body_is_expanded() {
    local d="$WORK/a5"
    mkdir "$d"
    cat <<'EOF' > "$d/dv.sh"
DELIM=FOO
cat <<$DELIM
FOO
value=$DELIM
$DELIM
printf 'AFTER_DV'
EOF
    ( cd "$d" && bash dv.sh > out.txt 2> err.txt )
    local rc=$?
    printf 'FOO\nvalue=FOO\nAFTER_DV' > "$d/exp.txt"
    cmp -s "$d/out.txt" "$d/exp.txt"
    local cmp_ok=$?
    local clean=0
    [[ ! -s "$d/err.txt" ]] && clean=1
    rm -rf "$d"
    [[ $rc -eq 0 && $cmp_ok -eq 0 && $clean -eq 1 ]]
}

c_heredoc_in_cmd_subst_subshell_and_trailing_nl_stripped() {
    local d="$WORK/a6"
    mkdir "$d"
    cat <<'CS_OUTER_EOF' > "$d/cs.sh"
var=OUTER
y=$( var=CHANGED; cat <<EOF
got=$var
EOF
)
printf '%s|%s' "$y" "$var" > res.txt
CS_OUTER_EOF
    ( cd "$d" && bash cs.sh > cs.stdout 2> cs.err )
    local rc=$?
    printf 'got=CHANGED|OUTER' > "$d/exp.txt"
    cmp -s "$d/res.txt" "$d/exp.txt"
    local cmp_ok=$?
    local rlen clean
    rlen=$(wc -c < "$d/res.txt")
    clean=0; [[ ! -s "$d/cs.err" ]] && clean=1
    rm -rf "$d"
    [[ $rc -eq 0 && $cmp_ok -eq 0 && "$rlen" -eq 17 && $clean -eq 1 ]]
}

c_multiline_cmdsub_in_heredoc_empty_body_and_no_final_nl() {
    local d="$WORK/a7"
    mkdir "$d"
    cat <<EOF > "$d/mc.out"
val=$(printf 'a\n\nb\n')
end
EOF
    printf 'val=a\n\nb\nend\n' > "$d/mc.exp"
    cmp -s "$d/mc.out" "$d/mc.exp"
    local cmp1=$?
    cat <<EOF > "$d/empty.out"
EOF
    local empty_ok=0
    [[ ! -s "$d/empty.out" ]] && empty_ok=1
    printf 'cat <<EOF > nonl.out\nabc\nEOF' > "$d/no_nl.sh"
    ( cd "$d" && bash no_nl.sh > no_nl.stdout 2> no_nl.err )
    local rc2=$?
    local nlen clean
    nlen=$(wc -c < "$d/nonl.out")
    clean=0; [[ ! -s "$d/no_nl.err" ]] && clean=1
    rm -rf "$d"
    [[ $cmp1 -eq 0 && $empty_ok -eq 1 && $rc2 -eq 0 && "$nlen" -eq 4 && $clean -eq 1 ]]
}

c_herestring_read_current_shell_vs_pipeline_subshell() {
    local d="$WORK/a8"
    mkdir "$d"
    cat <<'EOF' > "$d/rd.sh"
shopt -u lastpipe
var='orig'
IFS= read -r l1 <<< 'direct_val'
printf 'pipeval\n' | IFS= read -r l2
printf '%s|%s' "${l1-UNSET}" "${l2-UNSET}" > read_vars.txt
EOF
    ( cd "$d" && bash rd.sh > rd.stdout 2> rd.err )
    local rc=$?
    printf 'direct_val|UNSET' > "$d/exp.txt"
    cmp -s "$d/read_vars.txt" "$d/exp.txt"
    local cmp_ok=$?
    local rlen clean
    rlen=$(wc -c < "$d/read_vars.txt")
    clean=0; [[ ! -s "$d/rd.err" ]] && clean=1
    rm -rf "$d"
    [[ $rc -eq 0 && $cmp_ok -eq 0 && "$rlen" -eq 16 && $clean -eq 1 ]]
}

c_herestring_cmdsub_newlines_escape_space_and_ansic_quote() {
    local d="$WORK/a9"
    mkdir "$d"
    cat <<< $(printf 'x y\n\n') > "$d/h1"
    local var=V1
    cat <<< "$var"extra > "$d/h2"
    cat <<< a\ b > "$d/h3"
    cat <<< $'lit\nline2' > "$d/h4"
    printf 'x y\n' > "$d/e1"
    printf 'V1extra\n' > "$d/e2"
    printf 'a b\n' > "$d/e3"
    printf 'lit\nline2\n' > "$d/e4"
    cmp -s "$d/h1" "$d/e1" && cmp -s "$d/h2" "$d/e2" && cmp -s "$d/h3" "$d/e3" && cmp -s "$d/h4" "$d/e4"
    local ok=$?
    local l1 l4c l4l
    l1=$(wc -c < "$d/h1"); l4c=$(wc -c < "$d/h4"); l4l=$(wc -l < "$d/h4")
    rm -rf "$d"
    [[ $ok -eq 0 && "$l1" -eq 4 && "$l4c" -eq 10 && "$l4l" -eq 2 ]]
}

c_while_read_heredoc_current_shell_and_body_trailing_spaces_kept() {
    local d="$WORK/a10"
    mkdir "$d"
    local n=0 acc=''
    while IFS= read -r l; do
        n=$((n + 1))
        acc="${acc}${l}"
    done <<'EOF'
a
b
c
EOF
    cat <<EOF > "$d/ts.out"
x   
EOF
    local ts_len
    ts_len=$(wc -c < "$d/ts.out")
    local n_pipe=0
    cat <<'EOF' | while IFS= read -r l; do n_pipe=$((n_pipe + 1)); done
p1
p2
EOF
    rm -rf "$d"
    [[ "$n" -eq 3 && "$acc" == 'abc' && "$ts_len" -eq 5 && "$n_pipe" -eq 0 ]]
}

run_check two_heredocs_or_herestrings_last_redirection_wins c_two_heredocs_and_two_herestrings_last_wins
run_check delimiter_trailing_space_or_extra_word_consumed_as_body c_trailing_space_and_extra_word_on_delimiter_lines_consumed
run_check dash_tab_with_quoted_delimiter_strips_tabs_blocks_expansion c_dash_tab_quoted_delimiter_with_space_strips_tabs_no_expand
run_check dash_tab_blank_tab_lines_emptied_space_tab_kept c_dash_tab_blank_tab_only_lines_vs_space_tab_lines
run_check delimiter_word_literal_dollar_body_expands_dollar c_delimiter_word_not_parameter_expanded_body_is_expanded
run_check cmd_subst_heredoc_runs_in_subshell_strips_trailing_nl c_heredoc_in_cmd_subst_subshell_and_trailing_nl_stripped
run_check multiline_cmdsub_in_heredoc_empty_body_no_final_nl_delim c_multiline_cmdsub_in_heredoc_empty_body_and_no_final_nl
run_check herestring_read_sets_current_shell_var_pipeline_subshell_unset c_herestring_read_current_shell_vs_pipeline_subshell
run_check herestring_cmdsub_esc_space_ansic_and_adjacent_text c_herestring_cmdsub_newlines_escape_space_and_ansic_quote
run_check while_read_heredoc_accumulates_in_current_shell_trailing_spaces c_while_read_heredoc_current_shell_and_body_trailing_spaces_kept

rm -rf "$WORK"
[[ ${#keys[@]} -eq 10 ]]
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
two_heredocs_or_herestrings_last_redirection_wins=true
delimiter_trailing_space_or_extra_word_consumed_as_body=true
dash_tab_with_quoted_delimiter_strips_tabs_blocks_expansion=true
dash_tab_blank_tab_lines_emptied_space_tab_kept=true
delimiter_word_literal_dollar_body_expands_dollar=true
cmd_subst_heredoc_runs_in_subshell_strips_trailing_nl=true
multiline_cmdsub_in_heredoc_empty_body_no_final_nl_delim=true
herestring_read_sets_current_shell_var_pipeline_subshell_unset=true
herestring_cmdsub_esc_space_ansic_and_adjacent_text=true
while_read_heredoc_accumulates_in_current_shell_trailing_spaces=true
```

进阶 10 项输出全部为 true，逐项解释其证明的机制与精确数值：

- 多重重定向与终止行边界：`two_heredocs_or_herestrings_last_redirection_wins` 在同一命令上写 `cat` 加两组 here-doc 运算符，Bash 按运算符出现顺序依次读取两段 here-doc 正文（不会跳过第一段去读第二段），但文件描述符 0 最终绑定到**最后**一个重定向，所以落盘内容精确等于第二段正文加换行，后续 `printf DONE` 照常执行且 stderr 为空；两个 here-string 连续写时同理输出 `second` 加换行（`wc -c` 为 7 字节）；`delimiter_trailing_space_or_extra_word_consumed_as_body`验证 `EOF ` 与 `EOF extra` 两种行都被吃进正文而不是终止 here-doc——第一段后面的干净 `EOF` 正常终止使 stderr 大小为 0（总输出 36 字节），第二段在干净 `EOF` 结束后马上执行了紧跟的 `printf`（生成 `t2_after.txt` 内容精确为 T2_AFTER），反证 `EOF extra` 并没有终止 here-doc。
- `<<-` 组合变体与空白 TAB 行：`dash_tab_with_quoted_delimiter_strips_tabs_blocks_expansion` 使用 `cat <<- 'EOF'`（`<<-` 与引号定界符之间故意加一个空格）证明运算符后空格合法、行首 TAB 照样剥离，同时因为定界符带单引号所以即使内层脚本里定义了同名变量正文 `$var` 依然字面不展开（输出精确为 `$var literal` 和 `TAB2` 两行共 18 字节），终止行 TAB 加 EOF 闭合后脚本继续；`dash_tab_blank_tab_lines_emptied_space_tab_kept` 用三个特殊行验证：只含两个 TAB 的行被剥成纯换行空行，「空格加 TAB」行原样保留，普通 TAB 加文字行去掉 TAB，合并字节数为 9、行数为 3。
- 定界符词不做变量展开：`delimiter_word_literal_dollar_body_expands_dollar` 把脚本里的定界符写成 `<<$DELIM`（事先令 变量 `DELIM` 赋值为 `FOO`），正文依次放一行字面 `FOO`、一行 value=$DELIM（纯文本展示）、一行字面 `$DELIM` 来终止，最后跟 `printf AFTER_DV`。实测输出精确是 `FOO` 换行 value=FOO（纯文本展示） 换行 `AFTER_DV`：第一行 `FOO` 并没有终止 here-doc（证明 Bash 对定界符词只做引号去除而不做参数展开，要找的是字面 `$DELIM` 这一行），而正文第二行 `$DELIM` 却正常展开成了 `FOO`（证明未引号 here-doc 正文照样做参数展开），这条断言把「定界符不展开、正文展开」的非对称规则一次性钉死。
- 命令替换与 here-string 混合展开：`cmd_subst_heredoc_runs_in_subshell_strips_trailing_nl` 在 `$()` 内先改变量再挂 here-doc 做 `cat`，输出到变量后外面变量保持原值，且捕获结果没有任何尾部换行（16 字节精确文本），同时证明子 shell 隔离与 `$()` 剥尾换行；`multiline_cmdsub_in_heredoc_empty_body_no_final_nl_delim` 一次性固定三个细节：here-doc 正文里写 `$(printf 'a\n\nb\n')` 时 `$()` 只剥最末尾换行而保留中间空行，紧接空正文的 here-doc（第一行就是终止符）产出 0 字节文件，而内层脚本最后一行定界符后面连文件末尾换行都没有时 Bash 依然正常识别终止符并输出 4 字节 `abc` 加换行（退出码 0 且 stderr 为空）；`herestring_cmdsub_esc_space_ansic_and_adjacent_text` 验证 `<<<` 后接 `$()` 的多余尾换行被剥、相邻未加引号后缀与展开变量拼接（`V1extra` 加换行 7 字节）、反斜杠空格经引号去除变普通空格、ANSI-C 引用 `$'...'` 先转成内嵌换行再由 here-string 补一个换行得到两行共 10 字节。
- 当前 shell 与管道子 shell：`herestring_read_sets_current_shell_var_pipeline_subshell_unset` 明确关闭 `lastpipe` 后对照：`read -r` 读入变量 `l1`（`IFS` 置空） 用 here-string 输入直接在**当前 shell** 中把 `l1` 设为 `direct_val`，而 左侧 `printf` 经管道喂给右侧 `read -r`（变量 `l2` 且 `IFS` 置空） 里的 `read` 跑在管道子 shell 中，父 shell 里 `l2` 仍不存在（打印 `UNSET`），拼接结果精确为 16 字节；`while_read_heredoc_accumulates_in_current_shell_trailing_spaces` 验证用 here-doc 重定向喂 `while` 循环（不经过管道）时累加器 `n` 和 `acc` 在当前 shell 里递增到 3 和 `abc`，把同一个 here-doc 改成接在管道符后喂循环时外层变量保持 0 不变，同时验证 here-doc **正文行末尾的三个空格被完整保留**（`x` 加三个空格加换行正好 5 字节，与定界符行尾空格导致不匹配形成鲜明对照）。

## 注意事项与适用边界

- 本文在 Windows 的 Cygwin Bash 5.3.20 与 MSYS Git Bash 5.2.26 上分别复核了非 CRLF 行为；两种 Bash 对 `.sh` 文件里 CRLF 回车换行的处理不同，涉及脚本文件行尾格式或需要精确控制回车字节时，务必固定使用 LF 换行并直接在你目标机器使用的那个 Bash 发行版上跑一遍测试，不要混用路径转换不同的两个 Bash。
- 在脚本正文里嵌套生成另一段含 here-doc 的脚本时，外层 here-doc 的定界符千万不要和内层脚本里出现的定界符同名——外层一旦遇到内层正文里独立成行的同名单词就会提前结束，把内层剩余代码裸露成外层 shell 语句引发语法错误或误执行；外层建议选用带明显业务前缀的长定界符。
- 对不可信输入拼接 here-doc 时，如果变量内容里可能包含恰好独占一行的定界符字符串（如恰好一行 `EOF`），here-doc 就会被提前截断并把后续内容当 shell 代码执行，造成注入风险；处理外部文本变量时优先用 `printf "%s"` 或 `printf "%s\n"` 直接输出变量值，不要把不可信数据直接内联进 here-doc 正文模板。
- 排查 here-doc 是否闭合不要依赖 `set -e` 或 `bash -n`：实测 `bash -n` 对缺少终止符的脚本同样返回退出码 0（仅在 stderr 打印警告），`set -e` 也不会因为一个 here-doc 未闭合而中止脚本；CI 里检查生成脚本模板完整性时，应显式检查 stderr 是否为空或 grep 警告关键字。

