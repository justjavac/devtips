---
title: 'WSL 执行脚本提示找不到解释器（exit 127）：CRLF 换行符惹的祸'
slug: wsl-crlf-script-error-fix
summary: 'Windows 的 CRLF 脚本在 Linux 报 127 找不到解释器，用 sed 去回车符修复。'
category: terminal-shell
tools: ['wsl']
toolVersion: 'WSL 2.5.9.0 (Ubuntu bash 5.2)'
verifiedAt: 2026-12-22
publishedAt: 2026-12-22
tags: ['wsl', 'bash', 'troubleshooting']
---
在 Windows 上用 VS Code、记事本写好了一个 `.sh` 脚本，拿到 WSL（或 Linux 服务器）里 `chmod +x` 后直接运行 `./run.sh`，结果终端报「找不到文件 / 找不到解释器」并返回退出码 **127**——可你明明 `ls` 看到这个文件就在那里！这种现象九成九是 **Windows 换行符（CRLF，`\r\n`）混进了脚本文件**导致的。

## 为什么一个 `\r` 会让系统说「文件不存在」？

- **Windows 文本换行**用两个字符：回车符 `\r`（Carriage Return）加换行符 `\n`（Line Feed），合称 **CRLF**；
- **Linux / macOS 换行**只用 `\n`（LF）。

当你的脚本第一行写的是 `#!/bin/bash` 但行尾带了 `\r\n` 时，Linux 内核读取脚本头部的 shebang（`#!` 后面指定解释器的路径）时，**它只按 `\n` 来断行，于是把 `\r` 也当成了路径的一部分**——认为你要执行的解释器不是 `/bin/bash`，而是 `/bin/bash\r`（路径末尾多了一个看不见的字符）！

操作系统去磁盘上找名为 `/bin/bash\r` 的程序，当然找不到，于是报「找不到所需文件 / `bad interpreter`（坏的解释器）」，退出码为 **127**（`command not found` 的标准退出码）。文件本身明明存在，报错文字却指向「找不到文件」，这就是 CRLF 坑最迷惑人的地方。

## 本机实测：复现报错并用 sed 一键修复

我们在 WSL Ubuntu 里用 `printf` 故意生成一个**每行末尾带 `\r\n`** 的 `run.sh` 脚本并加上可执行权限，先用 `file` 命令看换行符类型，再执行 `./run.sh`；随后用 `sed -i` 去掉行尾 `\r` 转成 LF 再重新执行：

`sed` 修复命令（单引号里的 `\r` 代表回车符，`$` 表示行尾，`-i` 表示原地修改文件）：

```bash
sed -i 's/\r$//' run.sh
```

本机真实执行与输出如下：

```bash
file run.sh; ./run.sh   # 修复前：检查换行符并直接运行脚本
```

```text
run.sh: Bourne-Again shell script, ASCII text executable, with CRLF line terminators
bash: line 9: ./run.sh: cannot execute: required file not found
before_exit=127
```

```bash
sed -i "s/\r$//" run.sh   # 用 sed 去掉行尾回车符
```

```text
run.sh: Bourne-Again shell script, ASCII text executable
script ran OK
after_exit=0
```

![WSL 执行脚本提示找不到解释器（exit 127）：CRLF 换行符惹的祸 终端实测输出截图](/images/wsl-crlf-script-error-fix-output.png)

## 看实测对比：从 `with CRLF line terminators` 到正常退出码 0

分两步对照输出看结果一目了然：

1. **修复前**：`file run.sh` 明确显示 `ASCII text executable, **with CRLF line terminators**`（带 CRLF 换行符）；直接执行时报错 `bash: ... ./run.sh: cannot execute: required file not found`，退出码 **`before_exit=127`**。
   - 顺便说下报错文案差异：不同 Linux 发行版和 Bash 版本，对「shebang 解释器路径不存在」的提示措辞略有不同——有些系统显示经典的 `/bin/bash^M: bad interpreter: No such file or directory`（`^M` 就是 `\r` 回车符的可见表示），较新版 Bash 会显示上面实测里的 `cannot execute: required file not found`。看到退出码 127 加上这类提示，先想到查换行符准没错。
2. **修复后**：执行 `sed -i "s/\r$//" run.sh` 后，`file` 输出里 **CRLF 字样消失了**（只剩 `Bourne-Again shell script, ASCII text executable`），再执行 `./run.sh` 正常打印 `script ran OK`，退出码变成 **`after_exit=0`**。

## 其他等效修复方法与批量处理

除了 `sed`，还有几种常用方法同样能达到效果（可任选熟悉的）：

- **`tr` 流式去回车**（覆盖写新文件，不依赖 GNU sed 的 `-i` 参数，兼容所有 Unix）：`tr -d '\r' < run.sh > run.fixed.sh && mv run.fixed.sh run.sh`；
- **dos2unix 工具**：`dos2unix run.sh`（如果系统装了 `dos2unix` 包最顺手，没装不想额外 apt 安装的话直接用上面的 `sed` 就够了）；
- **一次性把整个项目目录里的 `.sh` 脚本都转掉**：用 `find` 配合 `sed`：
  ```bash
  find . -name "*.sh" -type f -exec sed -i 's/\r$//' {} +
  ```
  注意执行前确认这些 `.sh` 文件确实是在 Linux 下运行的，把 CRLF 转 LF 对 Linux 脚本没有任何坏处。

## 根治办法：让 Git 和编辑器不再把 CRLF 带进 Linux

改好一次只是治标，下次从 Windows 再编辑保存又变回 CRLF 就白忙了。两个源头预防配置最管用：

1. **在项目里加 `.gitattributes` 强制脚本文件按 LF 提交与检出**：
   ```ini
   *.sh text eol=lf
   ```
   保存提交后，无论 Windows 上 Git 的 `core.autocrlf` 设成什么，只要仓库走 `.gitattributes`，所有 `.sh` 文件在 Linux（WSL）检出时都会强制保持 `LF` 换行。
2. **VS Code 右下角状态栏点换行符**：VS Code 窗口右下角状态栏会显示当前文件的换行模式（`CRLF` 或 `LF`），点击它就能直接切换成 `LF` 后按 `Ctrl + S` 保存；也可以在项目 `.vscode/settings.json` 里设 `"files.eol": "\n"` 让全团队保存时默认用 LF。

另外提醒一下 **Bash 的 `source` / `.` 加载方式与直接执行的区别**：在有些 Bash 版本里用 `bash run.sh`（显式交给 bash 读文件内容解释）可能容忍行尾 `\r` 跑到参数末尾或恰好 `echo` 打印出来看不出报错，但**只要走 `./run.sh` 让 Linux 内核按 shebang 找解释器，`\r` 就会卡住执行**——所以最稳妥的做法永远是在 Linux 下运行 shell 脚本前确认它是 LF 格式。
