---
title: 'WSL：在 Windows 终端直接执行一条 Linux 命令'
slug: wsl-exec-single-command
summary: 'wsl -e bash -c 与 wsl --cd 让你不进交互 shell 直接跑 Linux 命令。'
category: terminal-shell
tools: ['wsl']
toolVersion: 'WSL 2.5.9.0'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['wsl']
---

不必先敲 `wsl` 进 Linux 提示符再操作，在 PowerShell、CMD 或批处理脚本里用 `wsl -e` 就能把单条 Linux 命令当成本地命令跑，stdout 直接接回 Windows 管道。

## 操作

```powershell
# 查看当前正在运行的 WSL 发行版
wsl --list --running

# 直接执行一条 Linux 命令（-e 表示显式执行指定程序，不走默认登录 shell）
wsl -e bash -c "uname -sr && echo hello-from-wsl"

# 先切到指定 Windows 目录再执行（--cd 自动把盘符映射到 /mnt/<盘符>/...）
wsl --cd D:\Code\devtips -e bash -c "pwd"
```

在本机（WSL 2.5.9.0，Ubuntu 发行版）实测，上面后两条命令的输出分别是：

```text
Linux 6.6.87.2-microsoft-standard-WSL2
hello-from-wsl
```

以及：

```text
/mnt/d/Code/devtips
```

## 实测输出：默认继承目录与 `--cd` 指定目录的差别

用两组 `wsl` 调用对比「不加 `--cd`」和「加 `--cd D:\Code\devtips`」时 Linux 程序里 `pwd`（打印当前工作目录）的结果：

```powershell
wsl -e bash -c "pwd"   # 默认继承当前目录映射
```

```text
/mnt/d/Code/devtips
```

```powershell
wsl --cd D:\Code\devtips -e bash -c "pwd"   # --cd 切到指定目录
```

```text
/mnt/d/Code/devtips
```

![WSL：在 Windows 终端直接执行一条 Linux 命令 终端实测输出截图](/images/wsl-exec-single-command-output.png)

两组输出非常直观：

- 不加 `--cd` 时：`wsl.exe` 启动 Linux 进程会**自动把 Windows 当前所在盘符和目录映射成 `/mnt/<盘符>/...`**（本机执行命令时 Windows 工作目录在 `D:\Code\devtips`，所以 Linux 里 `pwd` 打印 `/mnt/d/Code/devtips`）；
- 加 `--cd D:\Code\devtips` 时：无论你在 Windows 的哪个目录敲这条命令，它都会强制先切到指定的 `D:\Code\devtips`（映射为 `/mnt/d/Code/devtips`）再执行 Linux 命令。把 `--cd` 换成 `C:\Users\justj` 就会打印 `/mnt/c/Users/justj`。

写批处理脚本时强烈建议显式加 `--cd`，不要依赖「脚本碰巧在哪个目录被双击/调用」——否则换个调用位置脚本就找错文件了。

另外两个在 Windows 终端调 Linux 命令时非常实用的提醒：

- **Git Bash 里给 `wsl` 传 `/` 开头参数会被 MSYS 自动改写成 Windows 盘符路径**：在 PowerShell 里执行 `wsl -d Ubuntu df -h /` 完全正常，但在 Git Bash 里 `/` 会被 MSYS 转成类似 `D:/Program Files/Git/...` 的路径传给 Linux 导致报 `No such file or directory`。在 Git Bash 里运行时加环境变量前缀 `MSYS_NO_PATHCONV=1 wsl.exe ...` 即可禁止路径转换；
- **`wsl --list` 输出是 UTF-16LE 编码**：在 Git Bash 里管道给 `grep` 或 `iconv` 常出现中文乱码或截断。交互查看状态直接在 **PowerShell** 里敲 `wsl --list --verbose`；写脚本只想要发行版名字（纯 ASCII 不涉中文）时加 `--quiet`（`wsl --list --quiet`），输出干净无提示语。

## 常见组合用法

Windows 项目目录在 `/mnt/d/...` 下时，可以直接借 Linux 工具处理文件：

```powershell
# 在指定项目目录下用 Linux grep 递归搜索
wsl --cd D:\Code\devtips -e bash -c "grep -rn 'slug' content/categories.json | head -3"

# 用 Linux 的 file 命令查看文件换行符/编码
wsl -e file /mnt/d/Code/devtips/package.json

# 指定某个已安装的发行版（多发行版机器必写）
wsl -d Ubuntu -e bash -c "python3 --version"

# 以指定用户身份运行
wsl -d Ubuntu -u root -e bash -c "whoami"
```

## `-e` 与直接 `wsl bash -c` 的区别

- `wsl -e bash -c "..."`：`--exec`（缩写 `-e`）**不经过默认 shell 包装**，参数原样交给目标程序，最适合脚本调用，减少一层引号转义歧义。
- `wsl bash -c "..."`：Windows 侧 `wsl.exe` 会把后面的参数拼成命令行再交给默认 shell 解析。参数里带 Windows 反斜杠路径、`$` 变量或双引号时，容易被提前吃掉一层。

推荐统一写成 `wsl -e bash -c "..."`，引号规则最可预期：外层用 Windows 终端的双引号包整段，Linux 内部需要字符串时改用单引号。

## 注意事项

- **`wsl --list` 输出是 UTF-16LE**：在 Git Bash 里直接管道给 `grep`、`tr` 或 `iconv`，中文提示语经常出现乱码或截断（本机中文系统实测 `wsl --list --running` 中文提示在 Git Bash 显示为乱码）。
  - 交互查看：直接在 **PowerShell** 窗口里敲 `wsl --list --verbose`，中文状态显示正常。
  - 脚本里只要发行版名字（纯 ASCII，不怕编码问题）：加 `--quiet`（`-q`）。本机实测 `wsl.exe --list --quiet` 干净输出 `Ubuntu`，没有任何提示语。
- **调用后 WSL 虚拟机会短暂驻留**：执行完命令后 VM 不会立刻关机，一般空闲几十秒后才自动回收内存。脚本连续调用多条命令时，比每条都重新冷启动快得多——尽量把相关命令合并到同一个 `bash -c` 里用 `&&` 串起来。
- **Windows 路径转换**：Windows 程序传给 `wsl -e` 的参数不会自动把 `D:\foo` 转成 `/mnt/d/foo`（`wsl` 只对 `--cd` 和互操作路径做了部分转换），给 Linux 程序的参数请自己写成 `/mnt/d/...` 形式。
- **在 Git Bash 里运行会被 MSYS 改写参数路径**：Git Bash 会把传给 `.exe` 的 `/`、`/mnt/d/...` 这类以斜杠开头的参数自动转换成 Windows 盘符路径。本机实测在 Git Bash 执行 `wsl.exe -d Ubuntu df -h /`，Linux 收到的 `/` 变成了 `C:/Users/.../windows-bash/...` 而报 `No such file or directory`；改成 `MSYS_NO_PATHCONV=1 wsl.exe -d Ubuntu df -h /` 后立即正常返回磁盘占用（`/` 挂载 1007G）。在 PowerShell 里运行则没有这个问题。
