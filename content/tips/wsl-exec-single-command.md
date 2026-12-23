---
title: 'WSL：在 Windows 终端直接执行一条 Linux 命令'
slug: wsl-exec-single-command
summary: 'wsl -e bash -c 与 wsl --cd 让你不进交互 shell 直接跑 Linux 命令。'
category: terminal-shell
tools: ['wsl']
toolVersion: 'WSL 2.5.9.0'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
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

## 常见报错与排查对照

从 Windows 一条命令调用 WSL，最大的坑不在 Linux 命令本身，而在 **PowerShell 先对参数做了什么处理** 以及 **环境变量/退出码怎么跨边界传**：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| wsl --cd ~ 想进 Linux 家目录，结果 pwd 显示 /mnt/c/Users/你的用户名 | 未加引号的 ~ 在传给 wsl.exe 之前就被 PowerShell 展开成了 Windows 用户目录 C:\Users\... | 给 wsl.exe 传字面量波浪号加单引号：wsl --cd '~' -e pwd（实测输出 /home/ubuntu）；或干脆省略 --cd 配合 Linux 内 cd ~ |
| wsl bash -c "echo $HOME" 打印出来的是空行或 Windows 上的路径 | 双引号在 Windows PowerShell 里先做了变量展开，$HOME 被 PowerShell 替换成 Windows 家目录或空字符串再交给 Linux | 外层命令用单引号包 bash 脚本体（如 wsl -e bash -c 'echo $HOME'），需要 PowerShell 插值的部分单独拼接或用参数传入 |
| 直接 wsl -l -v 或 wsl --status 在管道里变成一行行乱码或字符间带空格 | wsl.exe 的部分内置查询命令输出 UTF-16LE（每字符带 \0 字节），PowerShell 默认按控制台编码解码导致乱码或空字节 | 用 ProcessStartInfo 指定 StandardOutputEncoding = [Text.Encoding]::Unicode 捕获，或先去掉 NUL 字节再解析；纯 Linux 命令输出是 UTF-8/单字节不受影响 |
| PowerShell 里 export 的变量在 wsl 里读不到，或者读到了但没自动转路径 | Windows 环境变量默认不会全部自动同步进 WSL 用户环境（PATH 默认同步，普通自定义变量需显式声明 WSLENV） | 设置 $env:WSLENV = "MY_VAR/p"（多个用冒号隔开）：标志 /p 表示值是路径并在 Win 与 WSL 之间自动转换盘符格式 |
| wsl 里跑了脚本失败退出，PowerShell 检查 $LASTEXITCODE 却是 0 | 外面多套了一层 shell 且末尾加了或逻辑 true 兜底或 echo 命令把退出码覆盖成了最后一个命令（echo）的 0 | 保留原退出码写 bash -c "cmd; exit $?"，并在 Windows 侧每次调用后立即读取 $LASTEXITCODE（避免后面穿插其他原生命令覆盖它） |

## 进阶实战：WSLENV 路径透传、引号展开的 ~ 与退出码互传

这一段专门测试 Windows PowerShell 调 WSL 时最容易踩的「边界行为」：`~` 加不加单引号的真实落点差异、`WSLENV` 的 `/p` 标志能不能自动把 `D:\...` 转成 `/mnt/d/...`、Linux 退出码能不能原样传回 `$LASTEXITCODE`，以及 WSL 里能不能反向调用 Windows 程序。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Write-Output '== 1. 显式 -d 指定发行版与 -e 不走登录 shell =='
$distro = 'Ubuntu'
$who = (& wsl -d $distro -e whoami).Trim()
$sh = (& wsl -d $distro -e bash -c 'printf "%s" "$0"').Trim()
Write-Output ("linux_user={0} shell0={1}" -f $who, $sh)
if (-not $who -or $sh -ne 'bash') { throw 'wsl exec identity failed' }

Write-Output '== 2. --cd 切换 Linux 工作目录 vs Windows 路径继承 =='
$work = Join-Path ([IO.Path]::GetTempPath()) ('wslcd-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $work | Out-Null
try {
    $pwdInherit = (& wsl -d $distro -e bash -c 'pwd').Trim()
    $pwdCdWin = (& wsl -d $distro --cd $work -e pwd).Trim()
    $pwdCdTildeUnquoted = (& wsl -d $distro --cd ~ -e pwd).Trim()
    $pwdCdTildeQuoted = (& wsl -d $distro --cd '~' -e pwd).Trim()
    Write-Output ("inherit_pwd_has_mnt={0} cd_win_pwd={1}" -f $pwdInherit.StartsWith('/mnt/'), $pwdCdWin.StartsWith('/mnt/'))
    Write-Output ("tilde_unquoted_pwd={0} tilde_quoted_pwd={1}" -f $pwdCdTildeUnquoted, $pwdCdTildeQuoted)
    if (-not $pwdCdTildeQuoted.StartsWith('/home/')) { throw 'quoted tilde did not map to linux home' }
    if (-not $pwdCdWin.StartsWith('/mnt/')) { throw '--cd windows path mapping failed' }

    $expectedWin = (Resolve-Path $work).Path
    $expectedMapped = (& wsl -d $distro -e wslpath -u $expectedWin).Trim()

    Write-Output '== 3. WSLENV 环境变量跨边界传递与 /p 自动路径转换 =='
    $env:DEV_TIPS_WIN_DIR = $expectedWin
    $env:DEV_TIPS_FLAG = 'flag-ok'
    $oldWslEnv = $env:WSLENV
    $env:WSLENV = if ($oldWslEnv) { "DEV_TIPS_WIN_DIR/p:DEV_TIPS_FLAG:$oldWslEnv" } else { 'DEV_TIPS_WIN_DIR/p:DEV_TIPS_FLAG' }
    try {
        $gotDir = (& wsl -d $distro -e bash -c 'printf "%s" "$DEV_TIPS_WIN_DIR"').Trim()
        $gotFlag = (& wsl -d $distro -e bash -c 'printf "%s" "$DEV_TIPS_FLAG"').Trim()
        Write-Output ("wslenv_path_translated={0} wslenv_flag={1}" -f ($gotDir -eq $expectedMapped), $gotFlag)
        if ($gotDir -ne $expectedMapped -or $gotFlag -ne 'flag-ok') { throw 'WSLENV translation failed' }

        Write-Output '== 4. 退出码双向透传 =='
        & wsl -d $distro -e bash -c 'exit 42' | Out-Null
        $code42 = $LASTEXITCODE
        & wsl -d $distro -e bash -c 'exit 0' | Out-Null
        $code0 = $LASTEXITCODE
        Write-Output ("wsl_exit_42_got={0} wsl_exit_0_got={1}" -f $code42, $code0)
        if ($code42 -ne 42 -or $code0 -ne 0) { throw 'exit code passthrough failed' }

        Write-Output '== 5. WSL 内部回调 Windows 程序（双向互操作） =='
        $interop = (& wsl -d $distro -e bash -c 'cmd.exe /c echo interop-ok 2>/dev/null').Trim()
        Write-Output ("wsl_to_win_output={0}" -f ($interop -replace "`r", ''))
        if ($interop -notmatch 'interop-ok') { throw 'wsl to windows interop failed' }
    } finally {
        $env:WSLENV = $oldWslEnv
        Remove-Item Env:DEV_TIPS_WIN_DIR -ErrorAction SilentlyContinue
        Remove-Item Env:DEV_TIPS_FLAG -ErrorAction SilentlyContinue
    }
} finally {
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}
Write-Output 'ALL_ASSERTIONS_PASSED'
```

将脚本丢进全新临时目录执行（PowerShell 7.7.1 调用本机 WSL 2.5.9.0（Ubuntu 发行版）），返回码 0，实测控制台输出整理如下：

```text
== 1. 显式 -d 指定发行版与 -e 不走登录 shell ==
linux_user=ubuntu shell0=bash
== 2. --cd 切换 Linux 工作目录 vs Windows 路径继承 ==
inherit_pwd_has_mnt=True cd_win_pwd=True
tilde_unquoted_pwd=/mnt/c/Users/justj tilde_quoted_pwd=/home/ubuntu
== 3. WSLENV 环境变量跨边界传递与 /p 自动路径转换 ==
wslenv_path_translated=True wslenv_flag=flag-ok
== 4. 退出码双向透传 ==
wsl_exit_42_got=42 wsl_exit_0_got=0
== 5. WSL 内部回调 Windows 程序（双向互操作） ==
wsl_to_win_output=interop-ok
ALL_ASSERTIONS_PASSED
```

第 2 步是本机实测最打脸直觉的一行：`--cd ~`（不加引号）落到 `/mnt/c/Users/justj`，而 `--cd '~'`（加单引号）落到 `/home/ubuntu`——因为 `~` 是在 Windows 侧被 PowerShell 展开后才交给 `wsl.exe` 的。第 3 步 `WSLENV` 表现完美：Windows 侧把 `DEV_TIPS_WIN_DIR` 设为 `D:\Cache\temp\wslcd-...` 并打上 `/p` 标志后，Linux 里读到的已经是自动转换好的 `/mnt/d/...` 路径（`wslenv_path_translated=True`），普通字符串变量 `DEV_TIPS_FLAG` 也原样送达。第 4 步 `bash -c "exit 42"` 让 PowerShell 的 `$LASTEXITCODE` 精确变成 `42`，`exit 0` 则是 `0`，所以 Windows 侧完全可以靠 `$LASTEXITCODE` 判断 Linux 命令成败。第 5 步验证 WSL 双向互操作正常，在 Linux bash 里调用 `cmd.exe` 输出 `interop-ok` 并成功传回。

## 落地使用建议：选对场景用对工具

从 Windows 调 WSL 一行命令，把「PowerShell 先处理一遍参数」和「WSL 再处理一遍参数」想清楚就不会踩引号坑。

- 在脚本里固定调用某个发行版执行 Linux 工具：写 `wsl -d Ubuntu -e <程序> <参数>` 用 `-e` 显式指定可执行文件（不经过登录 shell 初始化），参数逐个传数组元素最安全。
- 需要在 Linux 特定目录执行一串 bash 命令：用 `wsl -d Ubuntu --cd 目录 -e bash -c '命令串'`（bash 命令串外层在 PowerShell 里用单引号包，防止 `$变量` 被 PowerShell 提前展开）。
- 想把 Windows 路径参数自动转成 `/mnt/...` 传给 WSL 命令：利用 `WSLENV` 环境变量的 `/p` 路径转换标志，比自己手写正则替换盘符可靠得多（注意它依赖 wsl 进程继承环境变量）。
- 在 PowerShell 里解析 `wsl -l -v` 等 wsl 内置查询输出乱码：这些内置命令输出 UTF-16LE，用指定 `StandardOutputEncoding = Unicode` 的 Process 捕获；而 `wsl -e <Linux命令>` 输出的是 Linux 原始字节流，处理方式不一样。
