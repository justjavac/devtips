---
title: 'git archive：导出不含 .git 目录的干净源码压缩包'
slug: git-archive
summary: 'git archive 按当前提交导出纯净源码包（或指定子目录），不含 .git 与未提交文件。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['git', 'git-workflow']
---

要给同事或交付方发一份项目源码压缩包，用 Windows 右键压缩文件夹经常会连 `.git`（几百 MB 历史对象）一起塞进去，甚至混入本地 `.env`、没提交的草稿文件。`git archive` 专门解决这件事：**严格按某个提交树导出干净的文件快照**。

## 常用命令

```bash
# 1. 导出当前 HEAD 为 tar 包
git archive --format=tar HEAD -o source.tar

# 2. 导出为 zip 包（Windows 用户拿到手直接双击解压）
git archive --format=zip HEAD -o source.zip

# 3. 导出指定提交或标签（比如给 v2.1.0 发布版打包）
git archive --format=zip v2.1.0 -o release-v2.1.0.zip

# 4. 只打包仓库里的某个子目录（注意：传的是相对路径，只取那个目录的树）
git archive --format=tar HEAD src docs -o code-docs.tar
```

## 本机实测结果

在测试仓库里故意留了一些未跟踪/未提交的文件，然后执行 `git archive` 并解开检查内容：

```bash
git archive --format=tar HEAD -o ../src.tar
mkdir -p ../unpacked
tar -xf ../src.tar -C ../unpacked
ls -A ../unpacked
test -d ../unpacked/.git || echo "NO .git directory in archive"
```

本机实际输出：

```text
a.txt c2.txt logtest.txt m.txt r.txt
NO .git directory in archive
```

可以看到两点关键特性都得到了验证：

1. **不含 `.git` 目录**：导出的包里没有任何 Git 版本控制元数据，解压出来就是普通文件目录。
2. **只含已提交的文件**：工作区里未提交的新文件不会被打包进去，拿到什么全看 `HEAD`（或你指定的提交）里有什么。

## 进阶玩法

### 导出前套上子文件夹前缀，解压不凌乱

直接 `git archive` 生成的 tar/zip 解开后文件会散落在当前目录顶层，很乱。加 `--prefix` 让所有文件都在统一子目录下：

```bash
# 解压后所有文件都在 my-app-v1.0.0/ 文件夹内
git archive --format=tar --prefix=my-app-v1.0.0/ v1.0.0 -o my-app.tar
```

注意 `--prefix` 末尾一定要带 `/`，否则前缀会直接拼在每个文件名的前面（变成 `my-app-v1.0.0a.txt` 这种怪异文件名）。

### 顺便过滤 `.gitattributes` 不想打包的文件

如果仓库里有测试数据、CI 配置不想放进发布压缩包，可以在 `.gitattributes` 中给它们标记 `export-ignore`：

```text
tests/ export-ignore
.github/ export-ignore
```

之后每次运行 `git archive` 都会自动排除这些路径，但本地工作区和仓库克隆完全不受影响。这比自己手动 `rm` 再压缩可靠得多，可重复执行。

## 注意事项

- **压缩 zip 需要 libzip 支持**：Git for Windows 官方发行版内置支持 `--format=zip`，Linux 下发行版一般也支持；若某个极简环境不支持 zip，改用默认的 `tar` 即可（`--format=tar` 永远支持）。
- **敏感文件防护**：`git archive` 打包的是你提交过的东西——如果 `.env` 或密钥文件当初被误 `git add` 提交进了 Git，它也会被原样打进压缩包！发给别人前先确认仓库里没有敏感文件入库。
