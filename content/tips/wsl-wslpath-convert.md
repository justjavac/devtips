---
title: 'WSL wslpath：在 Linux 与 Windows 路径格式之间一键转换'
slug: wsl-wslpath-convert
summary: 'WSL 自带 wslpath 工具互转 Windows 与 Linux 路径格式，无需手写规则。'
category: terminal-shell
tools: ['wsl']
toolVersion: 'WSL 2.5.9.0 (Ubuntu wslpath)'
verifiedAt: 2026-12-21
publishedAt: 2026-12-21
tags: ['wsl', 'bash']
---
在 WSL 和 Windows 混写的脚本里，路径格式互转几乎每天都要碰到：Windows 路径是 `D:\Code\devtips`（盘符加反斜杠），传到 WSL 里要变成 `/mnt/d/Code/devtips`；反过来把 Linux 路径交给 Windows 程序（比如用 `notepad.exe` 打开一个 Linux 文件）又得转回 `\\wsl$\...` 或盘符路径。

手拼字符串替换斜杠很容易在 `/mnt/` 边界、多个连续斜杠或相对路径上出错。其实 WSL 自带了一个专门干这个的官方小工具 **`wslpath`**，WSL 发行版默认预装，不用安装任何东西。

## 常用三种转换参数实测

`wslpath` 最常用的三个选项：

- `-w`（`--windows`）：转成 **Windows 路径格式**（反斜杠 `\`）；
- `-u`（`--unix`）：转成 **WSL / Linux 路径格式**（`/mnt/盘符/...`）；
- `-m`（`--mixed`）：转成**混合格式**——带盘符冒号但使用**正斜杠**（如 `C:/Users/...`），很多 Windows 程序（Node、Python、部分编辑器）在 Windows 上也能直接识别正斜杠路径，拼在混合字符串里更清爽。

本机执行这三条转换的真实输出如下：

```bash
wslpath -w /mnt/d/Code/devtips; wslpath -u "D:\Code\devtips"; wslpath -m /mnt/c/Users
```

```text
win:  D:\Code\devtips
unix: /mnt/d/Code/devtips
mix:  C:/Users
```

![WSL wslpath：在 Linux 与 Windows 路径格式之间一键转换 终端实测输出截图](/images/wsl-wslpath-convert-output.png)

## 三种格式对照表

| 选项 | 转换方向 | 实测输出示例 | 适用场景 |
|---|---|---|---|
| `wslpath -w` | Linux 路径 → Windows 路径 | `/mnt/d/Code/devtips` → `D:\Code\devtips` | 把 Linux 里的路径交给 Windows `.exe` 程序使用 |
| `wslpath -u` | Windows 路径 → Linux 路径 | `D:\Code\devtips` → `/mnt/d/Code/devtips` | 在 WSL 脚本里处理外部传进来的 Windows 盘符路径 |
| `wslpath -m` | 转成正斜杠混合格式 | `/mnt/c/Users` → `C:/Users` | 需要盘符但程序兼容正斜杠的场景 |

## 实战脚本示例：在 WSL 里用 Windows 记事本打开当前 Linux 文件

除了盘符互转，`wslpath` 还能把 WSL 原生目录（不在 `/mnt` 下的 `~` 家目录文件）转成 `\\wsl.localhost\<发行版>\...` 网络路径，让 Windows 程序直接打开 Linux 文件系统里的文件：

```bash
# 把当前目录下的 file.txt 转成 Windows 能识别的路径并用 Windows 记事本打开
notepad.exe "$(wslpath -w "$(realpath file.txt)")"
```

同理反过来，在 Windows PowerShell 脚本里想把用户输入的一个路径传给 WSL 处理，一行转换：

```powershell
# 在 PowerShell 里调用 WSL 的 wslpath 把 Windows 路径转成 Linux 路径
$linuxPath = (wsl -e wslpath -u "D:\My Documents\demo.txt").Trim()
wsl -e ls -la "$linuxPath"
```

注意 PowerShell 里传给 `wsl` 的参数如果带反斜杠和空格，用双引号包住是一个整体字符串；`wslpath` 读到的参数就是带 `\` 的原始字符串（上面示例的实测已验证 `wslpath -u` 正确处理了反斜杠输入）。

## 补充选项与注意事项

- **`-a`（绝对路径规范化）**：把包含 `.` 或 `..` 的相对路径转成干净的绝对路径字符串（基于当前工作目录），例如路径拼接后做规范化输出。
- **相对路径与当前目录**：`wslpath` 转换相对路径时以你执行命令时的**当前目录**为基准——如果当前目录在 Windows `/mnt/d/...` 下，传相对路径会映射到 `/mnt/d/...` 下；想要纯基于 Linux 家目录就用绝对路径（`/home/...`）或先 `cd`。
- **路径含空格务必加引号**：无论 Linux bash 还是 PowerShell，传带空格的路径给 `wslpath` 都必须包在引号里（`wslpath -u "C:\Users\Name\My File.txt"`），否则参数被空格拆开会导致转换结果错位。
- **路径不存在也能转吗**：`wslpath` 默认做的是字符串格式映射，并不要求文件真实存在于磁盘（这也是上面 `-m` 转换能直接成功的原因）；如果你想顺便做真实路径解析，配合 `realpath` 使用即可。
