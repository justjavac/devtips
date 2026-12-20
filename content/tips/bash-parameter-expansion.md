---
title: 'Bash 参数扩展：不调用外部命令也能截取文件名和后缀'
slug: bash-parameter-expansion
summary: 'Bash ${var##*/} 取文件名、${var%.*} 去后缀，纯内置解析比 basename 快得多。'
category: terminal-shell
tools: ['wsl']
toolVersion: 'GNU bash 5.2.21 (WSL2 Ubuntu)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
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

## 本机实测：普通路径与「坑人路径」的真实输出

先看普通路径 `archive.tar.gz`，在 WSL Bash 5.2.21 下的真实输出：

```text
full=/home/dev/project/archive.tar.gz
filename=archive.tar.gz
strip last ext=/home/dev/project/archive.tar
strip all ext=/home/dev/project/archive
```

对于单层目录且目录名里没有点的情况，`${path%%.*}` 看起来也能得到想要的结果。**但只要目录名里带了一个点，事情就变了！**

我们再测一个带点目录的路径 `p="/home/dev/v1.2/report.log"`，实际输出如下：

```text
full=/home/dev/v1.2/report.log
bad=${p%%.*} 的结果是：/home/dev/v1
good_dir=${p%/*} 是 /home/dev/v1.2，file=${p##*/} 是 report.log，正确去后缀后是 report
```

看中间那行：**`bad` 变成了 `/home/dev/v1`**！原本想只要文件名去掉 `.log`，结果 `${p%%.*}` 是从路径字符串的第一个 `.` 开始删，把目录名 `v1.2` 里的 `.2/report.log` 全部砍掉了，只剩半截目录路径！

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
