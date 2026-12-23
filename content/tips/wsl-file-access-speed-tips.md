---
title: 'WSL 访问 /mnt/d 太慢？小文件读写实测对比给你答案'
slug: wsl-file-access-speed-tips
summary: 'WSL 中在 /mnt/盘符 读写大量小文件比 Linux 原生目录慢一个数量级，项目尽量放 Linux 目录。'
category: terminal-shell
tools: ['wsl']
toolVersion: 'WSL 2.5.9.0 (kernel 6.6.87.2) / Ubuntu'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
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

## 常见报错与排查对照

遇到 WSL 构建慢、git status 慢时，先分清瓶颈是「跨文件系统元数据」还是「Linux 侧自身的其他配置」（如杀毒软件或自动挂载选项）：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| Windows 资源管理器访问 \\wsl$\Ubuntu 里的代码目录复制大量小文件也很慢 | 跨 9P 协议反向访问同样要为每个文件走一次网络式协议往返，方向反过来慢的原理一样 | 大批量同步小文件先在 Linux 内打 tar 包再在 Windows 解压单个大包，或者用 robocopy 多线程配合大包传输 |
| 代码已经放在 Linux 家目录了，但 git status 依然卡且提示 dubious ownership | 仓库目录 owner 与当前 WSL 用户 uid 不一致（例如用 root 和 ubuntu 两个用户交替操作过同一目录） | 统一用一个 Linux 用户跑 git 与构建工具，或确认目录归属后用 git config --global --add safe.directory 指定可信目录 |
| 在 /mnt/d 下执行 ls 或 Tab 补全卡顿，但在 D 盘 Windows 资源管理器里打开同一目录很快 | DrvFS 要把 NTFS 权限、大小写敏感属性等转成 Linux stat 元数据，9P 每次目录遍历都会带来大量跨边界请求 | 排查时可用 /mnt/d 挂载元数据缓存选项 metadata（需写入 /etc/wsl.conf 的 [automount] 并重启对应发行版生效） |
| 程序在 /mnt/d 下读写正常但偶发 Permission denied 或 chmod 不生效 | 默认 DrvFS 挂载未启用 metadata 时，Linux chmod 只改有限位标志，特殊权限（如 setuid）或符号链接创建受限 | 确需在 Windows 盘上跑依赖 Linux 权限位的工具时，在 wsl.conf 配置 [automount] options = "metadata" 后执行 wsl --terminate 重启发行版（会中断该发行版内进程，先保存工作） |
| npm/pip 装包在 Linux 目录里很快，一换到 /mnt/d 就报 ETIMEDOUT 或锁文件冲突 | 包管理器依赖大量小文件原子重命名与锁文件操作，跨文件系统网络重定向语义下容易超时或句柄延迟释放 | 缓存目录也留在 Linux 侧（设 npm config set cache ~/.npm），项目源码尽量放 Linux 原生文件系统目录 |

## 进阶实战：区分「小文件元数据开销」与「流式吞吐」的对比基准

只看「写 300 个小文件」还不够全面——慢到底是慢在每个文件的创建/打开/属性查询（元数据），还是慢在读写内容本身？下面脚本在 ext4 和 `/mnt/d` 上分别预热 1 轮再连测 3 轮，对比「创建 300 文件」「一次 stat 查 300 文件大小」「打包并解包 tar」以及「cat 合并流式读」四个指标。

```bash
set -euo pipefail
exec 2>&1
LWORK=$(mktemp -d)
WBASE="/mnt/d/tmp"
mkdir -p "$WBASE"
WWORK=$(mktemp -d "$WBASE/wsl-io-bench.XXXXXX")
trap 'rm -rf "$LWORK" "$WWORK"' EXIT

now_ms() { date +%s%3N; }

one_round() {
  local base=$1 tag=$2
  local dir="$base/run_$tag"
  mkdir -p "$dir/src"
  local t0 t1 wm sm tm
  t0=$(now_ms)
  for i in $(seq 1 300); do
    printf 'file-%03d payload line one\npayload line two\n' "$i" > "$dir/src/item_$i.txt"
  done
  t1=$(now_ms); wm=$((t1 - t0))

  t0=$(now_ms)
  local total=0 sz
  local all_files=("$dir"/src/item_*.txt)
  while IFS= read -r sz; do total=$((total + sz)); done < <(stat -c '%s' "${all_files[@]}")
  t1=$(now_ms); sm=$((t1 - t0))

  t0=$(now_ms)
  tar -cf "$dir/bundle.tar" -C "$dir" src
  mkdir -p "$dir/unpack"
  tar -xf "$dir/bundle.tar" -C "$dir/unpack"
  t1=$(now_ms); tm=$((t1 - t0))

  local uc
  uc=$(find "$dir/unpack/src" -type f | wc -l)
  [ "$uc" -eq 300 ]
  [ "$total" -eq 12900 ]
  echo "$wm $sm $tm"
}

echo "== 预热 1 轮后连续实测 3 轮（单位 ms，格式：write / stat / tar打包解包） =="
one_round "$LWORK" warm >/dev/null
one_round "$WWORK" warm >/dev/null

for r in 1 2 3; do
  read -r lw ls lt <<< "$(one_round "$LWORK" "r$r")"
  read -r ww ws wt <<< "$(one_round "$WWORK" "r$r")"
  echo "round $r: linux_ext4 write=$lw stat=$ls tar=$lt | win_mnt_d write=$ww stat=$ws tar=$wt"
done

echo "== 已有文件连续流式读取（cat 300 个文件按字节汇总，取 3 次最好成绩） =="
for pair in "linux_ext4:$LWORK/run_r1/src" "win_drvfs:$WWORK/run_r1/src"; do
  label=${pair%%:*}; dir=${pair#*:}
  best=999999
  for r in 1 2 3; do
    t0=$(now_ms)
    bytes=$(cat "$dir"/item_*.txt | wc -c)
    t1=$(now_ms)
    ms=$((t1 - t0))
    [ "$ms" -lt "$best" ] && best=$ms
  done
  echo "$label stream_read_best_of_3_ms=$best bytes=$bytes"
  [ "$bytes" -eq 12900 ]
done
echo "ALL_ASSERTIONS_PASSED"
```

下面是在 WSL 2.5.9.0 / Ubuntu（ext4 原生 /tmp 对比 DrvFS /mnt/d，预热后各测 3 轮） 环境实测执行这段脚本后的真实输出（进程正常结束，退出码 0）：

```text
== 预热 1 轮后连续实测 3 轮（单位 ms，格式：write / stat / tar打包解包） ==
round 1: linux_ext4 write=8 stat=4 tar=9 | win_mnt_d write=3455 stat=2764 tar=2470
round 2: linux_ext4 write=9 stat=7 tar=11 | win_mnt_d write=2125 stat=816 tar=1920
round 3: linux_ext4 write=8 stat=4 tar=10 | win_mnt_d write=1249 stat=693 tar=1953
== 已有文件连续流式读取（cat 300 个文件按字节汇总，取 3 次最好成绩） ==
linux_ext4 stream_read_best_of_3_ms=7 bytes=12900
win_drvfs stream_read_best_of_3_ms=944 bytes=12900
ALL_ASSERTIONS_PASSED
```

看实测 3 轮的中位数数字对比非常悬殊：创建 300 个小文件 ext4 中位数只要 `8ms`，而 `/mnt/d` 要 `2125ms`（约 265 倍）；单次 `stat` 查 300 个文件 ext4 中位数 `4ms`，`/mnt/d` 中位数 `816ms`（约 204 倍）；打包并解包 tar 也从 `10ms` 涨到 `1953ms`（约 195 倍；其中第 1 轮 `/mnt/d` 写入耗时达 `3455ms`、读取 stat 达 `2764ms`，跨盘冷缓存波动也更大）。最有启发的是最后一组「把已有 300 个文件用 `cat` 拼成单流读」——内容总量完全相同（12900 字节），ext4 最好成绩只花 `7ms`，`/mnt/d` 依然要 `944ms`（约 135 倍）！这说明跨 9P 的瓶颈主要不在「顺序读字节带宽」，而在**每打开一个文件都要跨边界做一次查找与打开协商**。所以哪怕只是 `grep -r` 遍历几千个小文件都会很慢；真要拷大量小文件，在 Linux 侧打成一个 tar 流式写到目标盘、再在目标侧解包，通常比逐文件 cp 划算得多。

## 方案对比与使用时机

WSL 跨文件系统慢的根源是 9P 协议的文件打开/元数据往返成本，而不是磁盘本身读写慢——按文件数量优化最有效。

- 用 Linux 工具链（gcc、npm、pytest、git）做日常编译测试：代码放在 WSL 自己的 ext4 家目录（`~/projects`），Windows 侧编辑器通过 `\\wsl$\Ubuntu\...` 访问，两边都快。
- 代码必须留在 Windows 盘（如 D:\）由 Windows IDE 管理：减少在 WSL 里对该项目做全目录 `find`/`grep -r`/`git status` 频繁扫描，构建输出目录（target/node_modules）也放 Linux 侧或配缓存目录。
- 需要在 ext4 与 `/mnt/d` 之间搬运大量小文件：先在源侧打成单个 tar 包再写单流到目标盘解包（减少 9P 单文件 open 协商次数），比逐文件 `cp -r` 快得多。
- 在 `/mnt/d` 下遇到权限位/chmod 不生效或 git dubious ownership 报错：统一 Linux 用户身份，或在充分理解后配置 DrvFS `metadata` 挂载选项；不要为图方便直接 `chmod 777 -R` 整个项目目录。
