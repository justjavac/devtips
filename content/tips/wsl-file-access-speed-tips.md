---
title: 'WSL 访问 /mnt/d 太慢？小文件读写实测对比给你答案'
slug: wsl-file-access-speed-tips
summary: 'WSL 中在 /mnt/盘符 读写大量小文件比 Linux 原生目录慢一个数量级，项目尽量放 Linux 目录。'
category: terminal-shell
tools: ['wsl']
toolVersion: 'WSL 2.5.9.0 (kernel 6.6.87.2) / Ubuntu'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['wsl', 'performance', 'troubleshooting']
---

在 WSL 里跑 `npm install`、`pnpm build`、`git status` 或 Python 虚拟环境操作，感觉比想象慢好几倍？先看看你的项目目录在哪：如果是在 `/mnt/c/...` 或 `/mnt/d/...` 下面，慢的主要原因很可能就是**跨文件系统访问开销**。

## 实测基准：500 个小文件在 ext4 与 `/mnt/d` 的多轮读写对比

为了排除单次测试的偶然误差，我们把基准逻辑写成脚本 `bench.sh`：每轮在 Linux 原生 ext4 目录（`/tmp`）和 Windows NTFS 挂载目录（`/mnt/d`）各创建 500 个小文本文件并逐个读回内容，先跑 1 轮预热，再连续记录 3 轮正式耗时（单位毫秒）。

`bench.sh` 的核心测量方式（写一组、读一组，分别用 `date +%s%N` 纳秒时间戳求差并换算成毫秒，输出 `write_linux`、`write_win`、`read_linux`、`read_win` 四项）。

```bash
bash bench.sh   # 500 个小文件，1 轮预热 + 3 轮计时（单位 ms）
```

```text
warmup:  write_linux=14ms write_win=2416ms read_linux=6ms read_win=1911ms
round 1: write_linux=13ms write_win=1958ms read_linux=6ms read_win=1873ms
round 2: write_linux=18ms write_win=2666ms read_linux=9ms read_win=1415ms
round 3: write_linux=21ms write_win=2068ms read_linux=8ms read_win=1043ms
```

![WSL 访问 /mnt/d 太慢？小文件读写实测对比给你答案 终端实测输出截图](/images/wsl-file-access-speed-tips-output.png)

把上图的 4 行原始数据整理成表格，差距非常清楚（单位 ms，越小越快）：

| 轮次 | Linux ext4 写入 | `/mnt/d` 写入 | Linux ext4 读取 | `/mnt/d` 读取 |
|---|---|---|---|---|
| warmup（预热轮） | 14 | 2416 | 6 | 1911 |
| round 1 | 13 | 1958 | 6 | 1873 |
| round 2 | 18 | 2666 | 9 | 1415 |
| round 3 | 21 | 2068 | 8 | 1043 |

这组真实数据有三个值得讲透的现象：

1. **跨文件系统读写慢了约两个数量级**：ext4 写 500 个小文件只需 13–21ms，`/mnt/d` 需要 2 秒上下（相差约 100–150 倍）；读取更夸张，ext4 页缓存下只要 6–9ms，`/mnt/d` 跨协议逐个打开 Windows 文件句柄需要 1–2 秒。这正是 `node_modules` 安装在 `/mnt/c` 下时 `npm install`、`git status` 异常慢的根源；
2. **数据有真实波动**：Windows 目录的读取耗时在不同轮次间在 1043–1911ms 之间浮动，说明会受到宿主机文件缓存状态和后台实时防护扫描调度的影响——**所以性能测试一定要多轮测量看区间，不能只挑最快或最慢的一次当结论**；
3. **为什么预热后再测**：第一轮通常伴随着虚拟磁盘文件首次分配、连接句柄初始化等一次性开销，多轮预热后的数据才能反映稳态工作负载。

实操结论：在 WSL 里跑 Linux 工具链（Node、Python、Rust 等），把项目代码放在 `~/projects`（Linux 原生 ext4 目录）下，Windows 侧想查看文件用 `explorer.exe .` 或资源管理器访问 `\\wsl$\Ubuntu\home\你的用户名` 即可，读写性能立省几十倍。只有给 Windows 原生程序共享文件时才放在 `/mnt/d` 这类挂载目录。

## 为什么 `/mnt/c`、`/mnt/d` 会这么慢

WSL 2 本质是一台运行 Linux 内核的轻量虚拟机，拥有自己的虚拟磁盘（`ext4.vhdx`）：

1. **Linux 原生路径（如 `/home/...`、`/root/...`、`/tmp`）**：直接读写虚拟机里的 `ext4` 文件系统，走 Linux 原生 VFS 层，系统调用开销极低，元数据操作（创建文件、改权限、列目录）几乎零额外成本。
2. **`/mnt/c`、`/mnt/d` 挂载路径**：Windows 的 NTFS 文件通过 `9P` 协议转发给 Linux 虚拟机访问。每次打开文件、读取 inode 元数据、`stat`、权限检查都要跨一次虚拟机边界通信；而像 `git status` 或前端打包工具这类操作，动辄要对成千上万个 `node_modules` 小文件做元数据查询，延迟就会被放大几十倍。

此外，Windows Defender 等杀毒软件的实时扫描在 Windows 侧拦截文件创建时，也会叠加在每次跨系统写操作之上。

## 实操建议

### 1. Linux 工具链干活的代码放 Linux 家目录

如果你用 WSL 跑 Linux 版 Node/Python/Rust/Go 编译，把代码放在 `~/projects`（即 `/home/你的用户名/projects`）下，性能直接起飞。Windows 侧想查看文件，直接在资源管理器地址栏输入：

```text
\\wsl$\Ubuntu\home\你的用户名\projects
```

（或者在 VS Code 终端里输入 `explorer.exe .` 直接打开当前 Linux 目录对应的 Windows 资源管理器窗口。）

### 2. 必须操作 Windows 目录时，减少文件元数据操作

有时你必须在 `/mnt/d` 下处理项目文件（比如团队共享同一个 Windows 目录），可以做些折中优化：

- 把大包管理器的全局 store/cache 放在 Linux 原生目录（`pnpm store`、pip/uv cache 默认就在 Linux 家目录下，这点天然有优势），只在项目本地留链接；
- 排除杀毒软件对项目工作目录的频繁实时扫描（自行权衡安全策略）；
- 避免在 WSL 的 `/mnt/d` 里对大型 `node_modules` 执行全量递归 `grep`/`find`，能限定子目录就限定子目录。

### 3. 注意 Windows 与 Linux 混写时的权限与换行

在 `/mnt/d` 下从 Linux 里修改文件，Windows 权限和 Linux chmod 权限映射偶尔会让人困惑（挂载默认 `metadata` 选项未开启时，`chmod +x` 无法真正改 Windows 执行属性）。shell 脚本如果需要可执行权限，放到 Linux 原生目录下维护更省心；同时注意 Git 的 `core.autocrlf` 配置，避免跨系统编辑 shell 脚本时混入 CRLF 导致 `bash` 报 `$'\r': command not found`。
