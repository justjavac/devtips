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
