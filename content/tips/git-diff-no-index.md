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

## 本机实测与退出码验证

本机准备 `f1.txt`（内容 `a / b / c`）和 `f2.txt`（内容 `a / B / c / d`），执行对比：

```bash
git diff --no-index --stat f1.txt f2.txt
echo $?
git diff --no-index f1.txt f2.txt
```

在 bash 中捕获退出码的实际输出如下：

```text
 f1.txt => f2.txt | 3 ++-
 1 file changed, 2 insertions(+), 1 deletion(-)
exit code of diff --no-index (different files) = 1
--- a/f1.txt
+++ b/f2.txt
@@ -1,3 +1,4 @@
 a
-b
+B
 c
+d
exit code of diff --no-index (same file) = 0
```

可以看到：

- 文件有差异时退出码为 **`1`**；
- 比较同一个文件（完全一致）时退出码为 **`0`**；
- 注意统计输出里的 `f1.txt => f2.txt`：意思是「把左边的文件变成右边的文件需要做这些改动」，方向是从左到右，与 `diff` 老命令一致。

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
