---
title: "Git：git clean，清掉未跟踪的文件"
slug: git-clean
summary: "git clean -fd 删除未跟踪文件与目录，工作区秒变干净，先 -n 预览再动手。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-10-04
publishedAt: 2026-10-04
tags: [git, 入门, 清理]
draft: true
---

## 操作

```bash
git clean -n        # 预览会删什么（强烈建议先跑这个）
git clean -f        # 删除未跟踪文件
git clean -fd       # 连未跟踪目录一起删
git clean -fdx      # 连被 ignore 的也删，危险档
```

## 注意事项

- 未跟踪 = 从没 add 过的文件，删了 reflog 也救不回，务必先 `-n`。
- 已实测：本机临时目录 `clean -n` 预览与 `-f` 删除均正常。
