---
title: 'Bash 进程替换 <(...)：不建临时文件直接比较两个命令输出'
slug: bash-process-substitution
summary: '用 diff <(cmd1) <(cmd2) 进程替换直接对比命令输出，省去临时文件。'
category: terminal-shell
tools: ['wsl']
toolVersion: 'GNU bash 5.2.21 (WSL2)'
verifiedAt: 2026-12-21
publishedAt: 2026-12-21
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
