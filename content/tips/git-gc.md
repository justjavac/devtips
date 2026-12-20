---
title: "Git：仓库瘦身，git gc 与 gc.auto"
slug: git-gc
summary: "git gc 打包松散对象、清理无效文件，仓库越用越慢的自救。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-10-07
publishedAt: 2026-10-07
tags: [git, 清理, 维护]
draft: true
---

## 操作

```bash
git gc                 # 常规垃圾回收
git gc --aggressive    # 更彻底（慢，偶尔用）
git count-objects -v   # 看松散对象数量
```

Git 平时也会自动 gc（gc.auto 阈值触发），手动跑适合刚删了大量分支或清过仓库。

## 注意事项

- gc 不删 reflog 里的记录，想彻底清要另配 expire 参数。
- 已实测：本机 `git gc` 与 count-objects 执行正常。
