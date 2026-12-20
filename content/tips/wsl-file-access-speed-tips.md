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

## 本机实测：同样创建 200 个小文件差多少

我们在 WSL（2.5.9.0，内核 `6.6.87.2-microsoft-standard-WSL2`）里，分别往 Linux 原生目录 `/tmp` 和 Windows 挂载目录 `/mnt/d`（通过 WSL 的 `9P` 跨系统文件协议桥接）连续创建 200 个写着一行文本的小文件，并用纳秒时间戳计算耗时：

```bash
mkdir -p /tmp/dt-io-linux
WIN_DIR="/mnt/d/dt-io-win-test"
mkdir -p "$WIN_DIR"

t0=$(date +%s%N)
for i in $(seq 1 200); do echo "data $i" > "/tmp/dt-io-linux/f$i.txt"; done
t1=$(date +%s%N)
for i in $(seq 1 200); do echo "data $i" > "$WIN_DIR/f$i.txt"; done
t2=$(date +%s%N)

echo "linux native dir: $(( (t1 - t0) / 1000000 )) ms"
echo "/mnt/d windows dir: $(( (t2 - t1) / 1000000 )) ms"
```

本机实测的真实结果：

```text
--- IO benchmark (200 small files) ---
linux native dir: 10 ms, /mnt/d windows dir: 257 ms
```

同样写 200 个小文本文件，Linux 原生目录只用了 **10 ms**，而 `/mnt/d` 花了 **257 ms**——**相差约 25 倍**！（具体时间随机器磁盘类型、杀毒软件实时扫描策略波动，但「相差一个数量级以上」这一趋势在 WSL 2 里是稳定的。）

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
