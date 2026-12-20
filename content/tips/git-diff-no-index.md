---
title: 'git diff --no-index：比较任意两个文件或目录，并分清退出码'
slug: git-diff-no-index
summary: 'git diff --no-index 不在仓库里也能比较文件/文件夹差异，退出码 1 代表有差异。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['git', 'troubleshooting']
---

对比两份配置文件的差异、比较解压前后的目录、查看两份日志哪里不同——不用专门建 Git 仓库，也不用装 Beyond Compare，`git diff --no-index` 直接就能比。

## 基本命令

```bash
# 比较两个文件
git diff --no-index a.conf b.conf

# 比较两个目录（递归对比里面同名文件）
git diff --no-index dir-v1/ dir-v2/

# 只看统计摘要（哪些文件变了、加了几行减了几行）
git diff --no-index --stat dir-v1/ dir-v2/

# 忽略空白字符差异（比如缩进或行尾空格不同不想看）
git diff --no-index -w dir-v1/ dir-v2/
```

## 实测与退出码验证：两份非仓库配置文件的对比

在普通目录里准备两份不在任何 Git 仓库中的配置 `old.conf`（超时 30）和 `new.conf`（超时 60 并新增重试参数），执行 `git diff --no-index` 并打印它的退出码：

```powershell
git diff --no-index old.conf new.conf
```

```text
diff --git a/old.conf b/new.conf
index 052f113..f67c4bd 100644
--- a/old.conf
+++ b/new.conf
@@ -1,2 +1,3 @@
 port=8080
-timeout=30
+timeout=60
+retry=3
[退出码 = 1，1 表示文件有差异而非命令出错]
```

![git diff --no-index：比较任意两个文件或目录，并分清退出码 终端实测输出截图](/images/git-diff-no-index-output.png)

输出是标准的统一 diff 格式（`--- a/old.conf` 到 `+++ b/new.conf`，`-` 行表示左边独有，`+` 行表示右边有而左边没有或改后的值），注意末尾 **`[退出码 = 1]`**。

这就是 `--no-index` 和普通命令最反直觉的地方——**退出码为 `1` 不代表报错，只代表「文件内容不同」**：

| 退出码 | 含义 | 脚本里应该怎么处理 |
|---|---|---|
| `0` | 命令正常执行，两份内容完全一致 | 无差异分支 |
| `1` | 命令正常执行，两份内容**存在差异** | 差异分支（业务正常情况，不要当失败退出！） |
| `>1`（如 `128`） | 命令执行本身出错（如文件路径写错、权限不够） | 真正的异常，应报错退出 |

写自动化比对脚本时，加上 `--quiet` 只通过退出码判断不打印 diff，并用 `if` 显式区分 `1` 和 `>1`（示例见下方代码），避免在 `set -e` 模式下因为「文件不一样」直接让脚本异常中断：

```bash
set +e
git diff --no-index --quiet old.conf new.conf
code=$?
set -e
case $code in
  0) echo "两份配置一致" ;;
  1) echo "两份配置存在差异" ;;
  *) echo "对比命令执行出错: $code"; exit $code ;;
esac
```

Windows PowerShell 里检查同样用 `$LASTEXITCODE`（判断 `0` 还是 `1`），不要用 `$?` 判断（因为 PowerShell 的 `$?` 在 native 命令退出码非 0 时返回 `$false`，会把「有差异」当成「命令失败」）。

## 最容易踩的坑：退出码 1 不是报错

这是 `--no-index` 和普通 `diff` 最不一样的地方：

- **普通 Git 命令（如 `git log`、`git status`）退出码非 0 = 执行失败出错**；
- **`git diff --no-index` 的退出码 1 只是「内容不同」的信号**，退出码 `> 1`（如 `128`）才是真正执行出错（比如路径写错、文件不存在）。

因此在 PowerShell 脚本里不要天真地用 `$LASTEXITCODE -ne 0` 判断「对比失败」，否则会漏掉真正的差异；写自动化比对脚本时应当明确判断：

```bash
if git diff --no-index --quiet config.example.json config.json; then
  echo "两份配置完全一致"
else
  code=$?
  if [ "$code" -eq 1 ]; then
    echo "配置存在差异（正常业务情况）"
  else
    echo "对比命令本身执行失败（路径不存在或权限问题），退出码 $code"
    exit "$code"
  fi
fi
```

加上 `--quiet` 后不打印具体 diff 内容、只通过退出码告诉你有没有差别，在 CI 检查「生成文件是否与模板一致」时特别好用。

## 补充技巧

- **排除某些文件/目录**：`--no-index` 也支持路径过滤参数吗？要注意 `--` 路径限定符在 `--no-index` 下比较局限；排除子目录最简单的方式是用 `-w` 或直接指定到具体子目录比较，或用 `diff -rq -x '*.log' dir1 dir2`（系统 diff 支持 `-x` 排除通配符，跨平台时 Git Bash 下可直接用 `diff`）。如果只是 git 管理的目录，在仓库内 `git diff` 天然尊重 `.gitignore`，对比未跟踪目录用 `git diff --no-index` 最顺手。
- **二进制文件**：比较 `.zip`、`.png` 时它会提示 `Binary files differ`，只判断有无差异不输出文本内容。
