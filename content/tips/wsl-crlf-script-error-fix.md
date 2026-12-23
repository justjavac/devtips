---
title: 'WSL 执行脚本提示找不到解释器（exit 127）：CRLF 换行符惹的祸'
slug: wsl-crlf-script-error-fix
summary: 'Windows 的 CRLF 脚本在 Linux 报 127 找不到解释器，用 sed 去回车符修复。'
category: terminal-shell
tools: ['wsl']
toolVersion: 'WSL 2.5.9.0 (Ubuntu bash 5.2)'
verifiedAt: 2026-12-22
publishedAt: 2026-12-22
updatedAt: 2026-12-23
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

## 常见报错与排查对照

报 `required file not found`（exit 127）时脚本文件明明就在眼前，这种「文件存在却报找不到」的错位感最容易让人误判方向：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 执行 ./run.sh 报 cannot execute: required file not found，退出码 127 | shebang 行是 #!/bin/bash\r，Linux 内核把解释器路径当成字面量 "/bin/bash\r"，系统里没有带 \r 的文件名所以报 ENOENT | 用 sed -i "s/\r$//" 或 python 二进制读写把 \r\n 换成 \n；先用 od -c 直接检查 run.sh 首行字节 确认末尾有 \r |
| 去掉 CRLF 后执行报 bad interpreter: /bin/bash^M: no such file or directory | 和上面同源，只是执行入口不同：直接 ./run.sh 走内核 shebang 解析报 ENOENT，某些调用方式或工具会先解析 #! 字符串再 exec | 根因相同都是行尾 \r，统一按字节检查并清除 \r\n 里的 \r，不要只看文本编辑器里「看起来正常」 |
| 文件首行有 UTF-8 BOM（EF BB BF）时执行提示第 1 行 No such file or directory 但后面命令居然跑了 | BOM 在 #! 前面导致内核不把它识别为 shebang 脚本，退回交给当前 bash 解释，bash 把带 BOM 的 #!... 当成第一条命令名去找所以找不到 | 同样用二进制方式剥掉开头 3 字节 EF BB BF（sed 1s/^\xef\xbb\xbf//）；带 BOM 的 shell 脚本应一律存成 UTF-8 无 BOM |
| Windows 上用 Git Bash 执行没问题，拷进 WSL 就报 127；或者用 sudo ./run.sh 报找不到 | sudo 下不继承交互 shell 的别名/函数或执行权限位丢失（脚本没有 x 权限时报 Permission denied 而非 127，注意区分） | Linux 侧跑脚本前确保 chmod +x 并保留 LF 换行；跨系统传脚本优先走 Git（配 .gitattributes eol=lf）而不是共享盘复制粘贴 |
| 用 VS Code 批量改完换行后，其他同事 pull 下来又变回 CRLF | 本地转换了工作区文件，但仓库没配 .gitattributes 强制 eol=lf，且同事本机 core.autocrlf=true 在 checkout 时又转成 CRLF | 仓库根目录提交 .gitattributes 写明 *.sh text eol=lf，并执行 git add --renormalize . 重新规范化索引里的行尾 |

## 进阶实战：一次复现 CRLF、UTF-8 BOM 与混合换行三种陷阱并安全修复

CRLF 和 BOM 都会让脚本第一行「出问题」，但触发机理和退出码并不一样。下面脚本同时造出纯 LF、纯 CRLF、带 UTF-8 BOM、以及一半 CRLF 一半 LF 的混合换行脚本各一份，先跑一遍记录真实报错，再做二进制级精准修复（只把 `\r\n` 转成 `\n`，保留文件里原本就正确的 LF 行）。

```bash
set -euo pipefail
exec 2>&1
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
cd "$WORK"
mkdir -p scripts/sub

printf '#!/bin/bash\necho LF_OK\n' > scripts/lf.sh
printf '#!/bin/bash\r\necho CRLF_OK\r\n' > scripts/crlf.sh
printf '\xEF\xBB\xBF#!/bin/bash\necho BOM_OK\n' > scripts/bom.sh
printf '#!/bin/bash\r\n# already LF line\necho MIXED_OK\r\n' > scripts/sub/mixed.sh

chmod +x scripts/*.sh scripts/sub/*.sh

echo "== 1. 修复前逐个尝试直接执行（复现 127 与 BOM 行1异常） =="
for f in scripts/crlf.sh scripts/bom.sh scripts/lf.sh; do
  rc=0
  out=$(./"$f" 2>&1) || rc=$?
  disp=$(printf '%s' "$out" | tr '\r' '#')
  echo "$f -> exit=$rc output=[$disp]"
done

echo "== 2. 识别所有异常脚本：CRLF 与 UTF-8 BOM 扫描 =="
while IFS= read -r -d '' f; do
  has_cr=no
  if grep -q $'\r' "$f"; then has_cr=yes; fi
  has_bom=no
  if [ "$(head -c 3 "$f" | od -An -tx1 | tr -d ' \n')" = "efbbbf" ]; then has_bom=yes; fi
  echo "scan $f crlf=$has_cr bom=$has_bom"
done < <(find scripts -name '*.sh' -type f -print0 | sort -z)

echo "== 3. 二进制安全修复：CRLF 转 LF 并剥 BOM，保留混合文件里原本的 LF 行 =="
python3 - <<'PY'
from pathlib import Path
fixed = 0
for p in sorted(Path('scripts').rglob('*.sh')):
    b = p.read_bytes()
    orig = b
    if b.startswith(b'\xef\xbb\xbf'):
        b = b[3:]
    b = b.replace(b'\r\n', b'\n')
    if b != orig:
        p.write_bytes(b)
        fixed += 1
        print(f"repaired {p} bytes {len(orig)}->{len(b)}")
print(f"repaired_total={fixed}")
assert fixed == 3
PY

for f in scripts/lf.sh scripts/crlf.sh scripts/bom.sh scripts/sub/mixed.sh; do
  chmod +x "$f"
  out=$(./"$f")
  disp=$(printf '%s' "$out" | tr '\r' '#')
  echo "after $f exit=0 out=[$disp]"
done

echo "== 4. 验证修复后 CRLF 计数归零 =="
cr_left=0
while IFS= read -r -d '' f; do
  if grep -q $'\r' "$f"; then cr_left=$((cr_left + 1)); fi
done < <(find scripts -name '*.sh' -type f -print0)
echo "remaining_crlf_files=$cr_left"
[ "$cr_left" -eq 0 ]
echo "ALL_ASSERTIONS_PASSED"
```

下面是真实跑出来的结果而非手写的示意：在 WSL 2.5.9.0 / Ubuntu（GNU bash 5.2.21，WSL 内原生 ext4 /tmp） 临时沙盒中执行该脚本退出码为 0，输出为：

```text
== 1. 修复前逐个尝试直接执行（复现 127 与 BOM 行1异常） ==
scripts/crlf.sh -> exit=127 output=[bash: line 18: ./scripts/crlf.sh: cannot execute: required file not found]
scripts/bom.sh -> exit=0 output=[./scripts/bom.sh: line 1: ﻿#!/bin/bash: No such file or directory
BOM_OK]
scripts/lf.sh -> exit=0 output=[LF_OK]
== 2. 识别所有异常脚本：CRLF 与 UTF-8 BOM 扫描 ==
scan scripts/bom.sh crlf=no bom=yes
scan scripts/crlf.sh crlf=yes bom=no
scan scripts/lf.sh crlf=no bom=no
scan scripts/sub/mixed.sh crlf=yes bom=no
== 3. 二进制安全修复：CRLF 转 LF 并剥 BOM，保留混合文件里原本的 LF 行 ==
repaired scripts/bom.sh bytes 27->24
repaired scripts/crlf.sh bytes 27->25
repaired scripts/sub/mixed.sh bytes 46->44
repaired_total=3
after scripts/lf.sh exit=0 out=[LF_OK]
after scripts/crlf.sh exit=0 out=[CRLF_OK]
after scripts/bom.sh exit=0 out=[BOM_OK]
after scripts/sub/mixed.sh exit=0 out=[MIXED_OK]
== 4. 验证修复后 CRLF 计数归零 ==
remaining_crlf_files=0
ALL_ASSERTIONS_PASSED
```

第 1 步展示了非常有意思的真实差异：CRLF 脚本直接报 `exit=127 ... required file not found`；而带 UTF-8 BOM 的脚本在 bash 里执行时退出码居然是 `0`（内核不认 BOM 开头的 shebang 后回退给 bash，bash 报了一行 `﻿#!/bin/bash: No such file or directory` 后继续执行了第 2 行 `echo BOM_OK`）——也就是说 BOM 不会让脚本完全跑不了，但会在日志里留下一行诡异报错并污染 `stderr`，一旦调用方对 stderr 敏感或解释器是 Python 等非 bash 程序，后果完全不同。第 3 步用 Python `b.replace(b"\r\n", b"\n")` 而不是粗暴删除所有 `\r`，所以 `mixed.sh` 原本正确的 LF 行原样保留（字节数 46 变 44 只少了两个 CR），4 个脚本修复后全部以退出码 0 干净运行，`remaining_crlf_files=0`。

## 实战中的取舍与相邻方案

遇到 WSL 报 `required file not found`（127）先怀疑换行符 `\r`，其次怀疑 UTF-8 BOM，两者表现不同但常一起出现。

- 偶尔一次把 Windows 写的脚本拷进 Linux 临时跑：用 `sed -i 's/\r$//' 脚本.sh` 或 Python 二进制 `b.replace(b'\r\n', b'\n')` 修一次即可（同时注意 `chmod +x`）。
- 团队仓库里 Windows 开发者和 Linux/WSL 开发者共同维护 `.sh` 脚本：在仓库 `.gitattributes` 里写 `*.sh text eol=lf` 根治，并提交一次 `git add --renormalize .` 规范化历史索引。
- 脚本里还有中文乱码或首行提示 `#!/bin/bash: No such file` 但后续行照样跑了：检查是否有 UTF-8 BOM（文件头 `EF BB BF`）在 shebang 前，一并剥成 UTF-8 无 BOM。
- 用编辑器改换行最省事：VS Code 右下角状态栏点 `CRLF` 切换成 `LF` 再保存（并把工作区编辑器默认 `files.eol` 设为 `\n`），避免每次靠命令行补救。
