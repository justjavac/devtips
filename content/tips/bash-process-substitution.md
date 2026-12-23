---
title: 'Bash 进程替换 <(...)：不建临时文件直接比较两个命令输出'
slug: bash-process-substitution
summary: '用 diff <(cmd1) <(cmd2) 进程替换直接对比命令输出，省去临时文件。'
category: terminal-shell
tools: ['wsl']
toolVersion: 'GNU bash 5.2.21 (WSL2)'
verifiedAt: 2026-12-21
publishedAt: 2026-12-21
updatedAt: 2026-12-23
tags: ['wsl', 'bash']
---
在 Linux / WSL 里想比较两个排序后的文件列表、或者比较两台机器目录清单的差异，常见做法是先各自落地成临时文件再比较：`cmd1 > /tmp/a.txt`、`cmd2 > /tmp/b.txt`、`diff /tmp/a.txt /tmp/b.txt`，最后还得记得 `rm` 清理临时文件。

Bash 的**进程替换（Process Substitution）** `<(...)` 可以让你不建任何临时文件，直接把一个命令的输出流伪装成一个文件路径传给需要文件参数的程序（比如 `diff`、`comm`）。

## 本机实测：对比两个列表的差集与合并输出

我们在 WSL Ubuntu 的 Bash 里准备两个文本列表：

- `a_list.txt`：`apple`、`banana`、`cherry`
- `b_list.txt`：`apple`、`cherry`、`date`

分别执行 `diff <(sort ...) <(sort ...)` 和 `cat <(...) <(...)`，看真实结果：

```bash
diff <(sort /tmp/a_list.txt) <(sort /tmp/b_list.txt); echo "exit=$?"
```

```text
2d1
< banana
3a3
> date
exit=1
```

```bash
cat <(echo first) <(echo second)
```

```text
first
second
```

![Bash 进程替换 <(...)：不建临时文件直接比较两个命令输出 终端实测输出截图](/images/bash-process-substitution-output.png)

## 读懂这两组输出

### 1. `diff` 部分：直接对两个排序流做差

`diff` 输出的含义一目了然（对照上面实测块里的 `2d1`、`< banana` 等行）：以第一个输入为基准，第 2 行少了 `banana`（`2d1`，`a` 里有而 `b` 里没有），第 3 行需要多出 `date`（`3a3`，`b` 里有而 `a` 里没有）。**`diff` 退出码 `1` 代表「有差异」，不是执行失败**（这点和普通报错区分，写脚本时留意）。

为什么示例里两边都先 `sort` 了一下？因为 `diff` 和 `comm` 比较文件差异时要求输入**已经有序**，无序列表直接 diff 会产生大量错位误报。你完全可以在括号里串任意复杂管道：比如 `diff <(ssh host1 ls /etc) <(ssh host2 ls /etc)` 直接对比两台远程服务器的目录文件清单。

### 2. `cat` 部分：把多个命令流拼起来读

`cat <(echo first) <(echo second)` 输出两行 `first` 和 `second`——对 `cat` 来说，`<(...)` 看起来就是两个普通的文件路径（在内核里对应 `/dev/fd/63`、`/dev/fd/62` 这类文件描述符句柄或命名管道），它只管顺序读流内容，根本不需要知道背后是文件还是正在运行的命令。

## 最常踩的坑：用 `sh` 执行会直接报语法错误

进程替换是 **Bash / zsh 的专有扩展特性，POSIX 标准的 `/bin/sh` 不支持**。在 Ubuntu / Debian 里，`/bin/sh` 默认链接到 `dash`（不是 bash），如果你写了 `diff <(...) <(...)` 的脚本却用下面方式执行：

```bash
# 错误示范：Ubuntu 下 sh 是 dash，会直接报错 Syntax error: "(" unexpected
sh my-script.sh
```

终端会立刻报 `Syntax error: "(" unexpected`。正确的执行方式是明确用 `bash` 运行（或给脚本加上 shebang `#!/usr/bin/env bash` 并 `chmod +x` 后 `./my-script.sh` 运行）。在脚本第一行养成写 `#!/usr/bin/env bash` 的习惯，就不会被默认 `sh` 坑到。

## 注意事项与常见场景

- **不要用变量去存 `<(...)` 返回的路径留着以后再用**：`<(cmd)` 产生的文件描述符只在**当前这条命令执行期间**有效。如果写 `f=<(ls); sleep 2; cat "$f"`，等 `sleep` 结束再 `cat` 时 fd 可能已经关闭或读不到数据。要延迟用就把命令写成一条管道直接执行。
- **读取速度慢的程序要同步等吗**：不需要手动加 sleep，管道本身有阻塞缓冲机制，读取端（如 `diff`）会自动按流接收数据直到上游命令写完关闭。
- **反向过程替换 `>(...)`**：如果要把程序的标准输出同时交给另一个程序处理，还有反向写法 `>(cmd)`（例如 `./run-task.sh > >(tee task.log)` 把输出同时写入日志文件并显示在屏幕上，脚本结束时要给 `tee` 留一点收尾时间再退出 shell，必要时配合 `wait`）。

## 常见报错与排查对照

进程替换 `<(...)` 本质上是 bash 帮你把命令的标准输出接到一个 `/dev/fd/N` 文件描述符上，它的坑几乎都来自「文件描述符生命周期」和「子 shell」这两件事：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| comm: file 1 is not in sorted order，或交集结果明显缺项 | comm 按有序流逐行归并比对，两个输入未排序时匹配位置会错位 | 统一写成 comm -12 <(sort -u a) <(sort -u b)；若跨机器比对注意 LC_ALL=C 保证字节序一致 |
| 执行时报 Syntax error: "(" unexpected | 用 sh script.sh 跑脚本，而 Debian/Ubuntu 上 sh 指向 dash，dash 不支持 <(...) 语法 | 脚本首行写 #!/usr/bin/env bash，用 bash script.sh 或 chmod +x 后 ./script.sh 执行 |
| 后台命令或稍后再读时提示 /dev/fd/63: No such file or directory | 进程替换打开的匿名管道 FD 只在当前 bash 存活且未关闭该 FD 期间有效，bash 退出后路径即失效 | 需要异步延迟读取、跨进程长期保存结果时改用 mktemp 真实临时文件并配 trap 清理 |
| while read 循环里累加的计数器，循环一结束就还原成 0 | cmd 经管道接入 while read 时，循环体运行在管道右侧的子 shell 中，退出后子 shell 变量随之销毁 | 改成 while IFS= read -r line; do ... done < <(cmd)，让循环在当前 shell 里读进程替换输出 |
| 极简容器里 diff <(...) <(...) 报 /dev/fd/63 权限或找不到设备 | 部分精简容器没有正确挂载 /proc 或 /dev/fd 符号链接 | 执行 ls -l /dev/fd 确认指向 /proc/self/fd；确实无 /dev/fd 的环境退回 mktemp 临时文件方案 |

## 进阶实战：软件包集合差集与 while 子 shell 陷阱对照

这段脚本模拟对比两台服务器的已安装软件包清单（行顺序故意打乱），用 `comm` 配合进程替换直接算交集和单边差集。最后用一个计数器实验直观对比「管道喂 while」与「进程替换喂 while」对变量的影响。

```bash
set -euo pipefail
exec 2>&1
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
cd "$WORK"

printf 'curl\ngit\npython3\nnode\n' > node01.txt
printf 'curl\njq\nnode\nuv\n' > node02.txt

echo "== 1. 进程替换给 comm 提供已排序流：两台机器软件包集合对比 =="
echo "-- 两边都有 (comm -12):"
comm -12 <(sort -u node01.txt) <(sort -u node02.txt) | paste -sd ',' -
echo "-- 仅 node01 有 (comm -23):"
comm -23 <(sort -u node01.txt) <(sort -u node02.txt) | paste -sd ',' -
echo "-- 仅 node02 有 (comm -13):"
comm -13 <(sort -u node01.txt) <(sort -u node02.txt) | paste -sd ',' -

echo "== 2. 顺序打乱但集合相同：排序后再 diff 判断一致 =="
printf 'node\ncurl\npython3\ngit\n' > shuffled.txt
if diff -q node01.txt <(sort node01.txt) >/dev/null 2>&1; then
  echo "raw_order_same=true"
else
  echo "raw_order_same=false (仅顺序不同)"
fi
if diff -q <(sort -u node01.txt) <(sort -u shuffled.txt) >/dev/null; then
  echo "set_equal=true"
fi

echo "== 3. while 循环计数：管道子 shell vs 进程替换 =="
n_pipe=0
printf 'a\nb\nc\nd\n' | while IFS= read -r line; do n_pipe=$((n_pipe + 1)); done
echo "after_pipe_while n_pipe=$n_pipe (子 shell 变量已丢弃)"

n_procsub=0
while IFS= read -r line; do n_procsub=$((n_procsub + 1)); done < <(printf 'a\nb\nc\nd\n')
echo "after_procsub_while n_procsub=$n_procsub (当前 shell 变量保留)"
[ "$n_procsub" -eq 4 ]
[ "$n_pipe" -eq 0 ]
echo "ALL_ASSERTIONS_PASSED"
```

我们在 WSL2 Ubuntu（GNU bash 5.2.21 / GNU coreutils） 下运行了上面的完整脚本，所有断言均通过（退出码 0），关键输出如下：

```text
== 1. 进程替换给 comm 提供已排序流：两台机器软件包集合对比 ==
-- 两边都有 (comm -12):
curl,node
-- 仅 node01 有 (comm -23):
git,python3
-- 仅 node02 有 (comm -13):
jq,uv
== 2. 顺序打乱但集合相同：排序后再 diff 判断一致 ==
raw_order_same=false (仅顺序不同)
set_equal=true
== 3. while 循环计数：管道子 shell vs 进程替换 ==
after_pipe_while n_pipe=0 (子 shell 变量已丢弃)
after_procsub_while n_procsub=4 (当前 shell 变量保留)
ALL_ASSERTIONS_PASSED
```

第 1 步的 `comm` 选项数字记法很容易背反：数字 `1`、`2`、`3` 分别代表「抑制第几列」，所以 `-12` 是抑制第 1、2 列、只输出第 3 列（两边共有，输出 `curl,node`），`-23` 是只留第 1 列（仅 `node01` 有的 `git,python3`），`-13` 是只留第 2 列（仅 `node02` 有的 `jq,uv`）。第 2 步说明为什么比较配置或清单集合时要先 `sort`：原文件顺序不同导致普通 `diff` 判定不同，但排序后 `set_equal=true`。第 3 步 `n_pipe=0` 对 `n_procsub=4` 是最直观的教训——凡是要在循环外使用循环里累加的变量，都不要用管道接 `while`，改用 `< <(...)`。

## 什么时候选它，什么时候换别的

进程替换适合一次性的命令输出对比和给当前 shell 循环喂数据，但别把它当成可长期保存的文件。

- 比较两个命令的即时输出（如两个环境的包列表差异）：`diff <(cmd1) <(cmd2)` 最干净，不用手工建删临时文件。
- 循环里统计计数且要在循环外使用结果：一定用 `while read ... done < <(cmd)`，避免管道子 shell 把变量累加吞掉。
- 结果要给另一个独立脚本稍后再读、或写入大型中间结果：老老实实用 `mktemp` 落盘并配 `trap` 清理，避免 `/dev/fd` 随进程退出失效。
- 脚本可能被 `sh script.sh` 调用：确认执行入口是 bash 再用 `<(...)`，面向 POSIX 通用 sh 的脚本保持传统临时文件写法。
