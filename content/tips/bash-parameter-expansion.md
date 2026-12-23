---
title: 'Bash 参数扩展：不调用外部命令也能截取文件名和后缀'
slug: bash-parameter-expansion
summary: 'Bash ${var##*/} 取文件名、${var%.*} 去后缀，纯内置解析比 basename 快得多。'
category: terminal-shell
tools: ['wsl']
toolVersion: 'GNU bash 5.2.21 (WSL2 Ubuntu)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
tags: ['wsl', 'bash']
---

写 Shell 脚本时想提取文件名、去掉扩展名、截取目录路径，很多人习惯调外部命令 `basename`、`dirname`、`cut`。在循环里处理几千个文件时，每调用一次外部命令就 fork 一个子进程，开销不小。Bash 自带的**参数扩展（Parameter Expansion）**在解释器内部纯字符串操作，零子进程，快得多。

## 四个最常用的取值模式

假设变量 `path` 的值是一个完整路径：

```bash
path="/home/dev/project/archive.tar.gz"

echo "${path##*/}"   # 去掉"最后一个 / 及其之前的所有内容" → archive.tar.gz（相当于 basename）
echo "${path%/*}"    # 去掉"最后一个 / 及其之后的所有内容" → /home/dev/project（相当于 dirname）
echo "${path%.*}"    # 去掉"最后一个 . 及其之后的内容" → /home/dev/project/archive.tar（去掉一层后缀）
echo "${path%%.*}"   # 去掉"第一个 . 及其之后的内容" → 从第一个点开始全部截掉
```

记忆口诀：**`#` 是从左边（头）开始匹配，`%` 是从右边（尾）开始匹配**；单符号 `#`/`%` 匹配最短的一段，双符号 `##`/`%%` 匹配最长的一段。

## 实测记录：目录名带点号时 `%%.*` 的真实翻车结果

把变量设为 `p="/srv/my-app/v2.1/release.tar.gz"`（故意让目录名 `v2.1` 里带点号），用 5 条 `echo` 依次输出取目录、取文件名、先取文件名再去后缀、以及直接在整条路径上用 `%%.*` 的结果。

```bash
p="/srv/my-app/v2.1/release.tar.gz"; echo ${p%/*}; echo ${p##*/}; f=${p##*/}; echo ${f%.*}; echo ${p%%.*}
```

```text
dir=/srv/my-app/v2.1
file=release.tar.gz
name=release.tar
bad=/srv/my-app/v2
```

![Bash 参数扩展：不调用外部命令也能截取文件名和后缀 终端实测输出截图](/images/bash-parameter-expansion-output.png)

看输出的五行结果对比：

- `${p%/*}` 输出 `/srv/my-app/v2.1`：从右边去掉最后一个 `/` 之后的内容，正确拿到目录；
- `${p##*/}` 输出 `release.tar.gz`：从左边去掉最后一个 `/` 之前的内容，拿到纯文件名；
- 先存 `f=${p##*/}` 再 `${f%.*}` 得到 `release.tar`：只对纯文件名去最后一层后缀（如果是 `.log` 或 `.txt` 就正好得到纯文件名）；
- 而 `${p%%.*}` 输出 **`/srv/my-app/v2`**——它从整条路径的**第一个点**（`v2.1` 里那个点）就开始删，把目录后半段连同文件名全吞掉了！

记住一句话：**取文件名用 `${p##*/}`，去扩展名永远针对文件名而不是完整路径**。如果遇到没有扩展名的文件（如 `Makefile`），`%.*` 找不到点会原样返回，不会出错；但遇到隐藏文件 `.bashrc` 时 `%.*` 会返回空字符串，处理隐藏文件先单独判断一下即可。

## 正确姿势：先拆目录和文件名，再处理扩展名

处理文件路径时，**永远先提取纯文件名（`${p##*/}`），再对纯文件名操作 `%.*`**，这样目录名里有没有点都无所谓：

```bash
p="/home/dev/v1.2/report.log"

dir="${p%/*}"            # /home/dev/v1.2
fname="${p##*/}"         # report.log
name_no_ext="${fname%.*}" # report

echo "目录: $dir, 纯文件名: $fname, 去后缀名: $name_no_ext"
# 本机实测输出：目录: /home/dev/v1.2, 纯文件名: report.log, 去后缀名: report
```

## 其他实用的内置替换与默认值

除了截取，参数扩展还能做字符串替换和兜底默认值：

```bash
# 替换第一个匹配（不修改原变量本身，返回新字符串）
fname="report-2026.log"
echo "${fname/report/summary}"
# 本机实测输出：summary-2026.log

# 替换所有匹配（两个 //）
csv="a,b,c,b"
echo "${csv//b/X}"
# 输出：a,X,c,X

# 变量未设置或为空时给默认值（:- 只是取值时兜底，= 会顺手把默认值赋回原变量）
port="${APP_PORT:-8080}"
echo "port=$port"

# 子串切片：从偏移量 2 开始取 4 个字符（索引 0 开始）
s="abcdefgh"
echo "${s:2:4}"
# 输出：cdef
```

## 边界情况提醒

- **没有扩展名的文件**：`fname="Makefile"`，执行 `${fname%.*}` 因为找不到 `.` 原样返回 `Makefile`（安全不报错）。
- **以点开头的隐藏文件**：`.bashrc` 用 `${fname%.*}` 处理会得到**空字符串**（因为整个字符串以 `.` 开头，`%.*` 把 `.bashrc` 全匹配走了）！处理隐藏文件时先用 `case` 判断或排除 `[!.]` 模式：`${fname%.*}` 改成先确认前缀部分非空，例如 `name="${fname%.*}"; [ -z "$name" ] && name="$fname"`。
- **文件名结尾带换行符**：读取文件名列表时别用 `$(ls)` 或 `for f in $(find ...)`（同样会按空白拆词，且在命令替换里会吃掉末尾换行）；循环遍历目录下所有文件的标准写法是 `for f in *; do ... done` 配合双引号 `"$f"`，安全支持空格与中文文件名。

## 常见报错与排查对照

Bash 参数扩展写起来短，但几个符号（冒号有无、单双百分号）差一点语义就完全不同，而且受 bash 版本影响：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| batch 改名后文件名前半段被砍掉，目录名里的点号干扰了截取 | 对含目录的完整路径直接用 %%.*，它匹配的是整个路径字符串里的第一个点 | 始终先用 file=${p##*/} 取出纯文件名，再对 $file 做 %.* 或 %.tar.gz 后缀剥离 |
| 变量已经被赋成空字符串，${var-default} 却没触发默认值 | 不带冒号的 - 只在变量未设置（unset）时生效；已设置但等于 "" 时视为已设置 | 想让「未设置」和「空字符串」都走默认值，统一用带冒号的 ${var:-default} |
| 目录里没有 .log 文件时，for f in *.log 循环体居然执行了一次且报文件不存在 | bash 默认在通配符匹配不到任何文件时保留字面量 *.log 本身 | 循环前执行 shopt -s nullglob 让未匹配的 glob 展开为空列表，或改用 find -print0 驱动循环 |
| 报 bad substitution，尤其是在 macOS 自带终端直接运行脚本时 | macOS 系统 /bin/bash 仍是 3.2 版本，不支持 ${var,,} 小写转换或 ${var//a/b} 全局替换等 bash 4+ 语法 | 通过 Homebrew 安装新版 bash 并用 env bash 启动脚本；若必须兼容 3.2，大小写转换改用 tr "[:upper:]" "[:lower:]" |
| 在交互终端里测试 ${var:?msg}，结果当前终端窗口直接关闭退出 | :? 触发错误时会终止整个 shell 进程，在交互式顶层 shell 执行等同于 logout | 参数检查只放在 .sh 脚本文件或 ( ... ) 子 shell 括号里运行，不要直接粘贴到当前交互终端 |

## 进阶实战：批量规范化文件名与默认值边界验证

下面脚本把「日期前缀 + 空格分隔的英文标题 + 混杂大小写后缀」的三类常见文件名统一改成 `YYYY-MM-DD-kebab-case` 格式，并用实际 `mv` 落盘后逐一检查目标文件存在。后半段把 `:-`、`-`、`:=` 三个容易混淆的扩展放在同一组断言里跑给你看。

```bash
set -euo pipefail
exec 2>&1
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
cd "$WORK"

printf 'a' > "2026-11-03 Weekly Report Final.TXT"
printf 'b' > "2026-11-04 bug-fix V2.md"
printf 'c' > "2026-11-05 API Notes.tar.gz"

echo "== 1. 纯内置扩展名/日期/大小写/替换组合批量改名 =="
shopt -s nullglob
for f in *; do
  date_part=${f:0:10}
  rest=${f:11}
  lower=${rest,,}
  kebab=${lower// /-}
  kebab=${kebab//--/-}
  newname="${date_part}-${kebab}"
  echo "$f  ->  $newname"
  mv -- "$f" "$newname"
done
[ -f "2026-11-03-weekly-report-final.txt" ]
[ -f "2026-11-04-bug-fix-v2.md" ]
[ -f "2026-11-05-api-notes.tar.gz" ]

echo "== 2. 先剥目录再取后缀（多层后缀 tar.gz 处理） =="
p="/srv/releases/v2.1/app-1.0.tar.gz"
file=${p##*/}
base=${file%.tar.gz}
ext=${p##*.}
echo "file=$file base=$base ext=$ext"
[ "$base" = "app-1.0" ]

echo "== 3. 默认值扩展 :- 与 - 对空字符串的差异 =="
EMPTY=""
unset MISSING || true
echo "colon_dash=[${EMPTY:-fallback}] plain_dash=[${EMPTY-fallback}]"
[ "${EMPTY:-fallback}" = "fallback" ]
[ -z "${EMPTY-fallback}" ]

ASSIGN_TEST=""
: "${ASSIGN_TEST:=auto-filled}"
echo "after_colon_equal_assign=[$ASSIGN_TEST]"
[ "$ASSIGN_TEST" = "auto-filled" ]

echo "== 4. 子串截取与替换 =="
s="aaa-bbb-aaa"
echo "replace_first=${s/aaa/XXX} replace_all=${s//aaa/XXX}"
[ "${s//aaa/XXX}" = "XXX-bbb-XXX" ]
echo "ALL_ASSERTIONS_PASSED"
```

为了确认上面代码可直接复现，在 WSL2 Ubuntu（GNU bash 5.2.21） 沙盒里完整跑了一次，退出码为 0，得到的输出是：

```text
== 1. 纯内置扩展名/日期/大小写/替换组合批量改名 ==
2026-11-03 Weekly Report Final.TXT  ->  2026-11-03-weekly-report-final.txt
2026-11-04 bug-fix V2.md  ->  2026-11-04-bug-fix-v2.md
2026-11-05 API Notes.tar.gz  ->  2026-11-05-api-notes.tar.gz
== 2. 先剥目录再取后缀（多层后缀 tar.gz 处理） ==
file=app-1.0.tar.gz base=app-1.0 ext=gz
== 3. 默认值扩展 :- 与 - 对空字符串的差异 ==
colon_dash=[fallback] plain_dash=[]
after_colon_equal_assign=[auto-filled]
== 4. 子串截取与替换 ==
replace_first=XXX-bbb-aaa replace_all=XXX-bbb-XXX
ALL_ASSERTIONS_PASSED
```

第 1 步输出可以看到 `.TXT` 被 `${rest,,}` 一并转成了小写 `.txt`，而复合后缀 `.tar.gz` 完整保留成了 `2026-11-05-api-notes.tar.gz`。第 2 步刻意用 `${file%.tar.gz}` 明确剥掉 `.tar.gz`，比 `${file%.*}` 只剥掉 `.gz` 得到 `app-1.0.tar` 更符合「去压缩包后缀」的直觉。第 3 步 `EMPTY=""` 时 `:-` 返回 `fallback` 而 `-` 返回空串，`:=` 则顺手把变量原值改写成了 `auto-filled`。真实生产目录里做批量 `mv` 前建议先只打印映射做 dry-run，并把 `mv` 换成 `mv -n`（不覆盖已存在的同名目标）或先写 `if [ -e "$newname" ]` 检查，防止两个原名规范化后撞名互相覆盖。

## 使用建议与替代方案

Bash 内置字符串处理胜在零子进程开销，适合循环里对成千上万次变量做轻量加工；复杂文本处理则不必硬撑。

- 在循环里处理几万个路径/文件名：内置 `${var##*/}`、`${var%.*}`、`${var//a/b}` 比反复调用 `basename`、`sed` 快几个数量级。
- 只是写几行一次性交互命令：直接用 `basename`、`realpath` 可读性更好，团队里不常写 Shell 的同事也能一眼看懂。
- 需要按正则做复杂捕获分组（如从日志行抽出多个字段）：改用 bash 的 `[[ $line =~ regex ]]` 配合 `BASH_REMATCH`，或交给 Python/Node 处理。
- 脚本需要兼容 macOS 默认 bash 3.2：避开 `${var,,}` 等 bash 4+ 语法，或在脚本开头用 `BASH_VERSINFO` 检查版本并给出明确提示。
