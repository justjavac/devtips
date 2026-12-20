---
title: "git sparse-checkout：超大仓库只拉你要的目录"
slug: git-sparse-checkout
summary: "sparse-checkout 只检出部分目录，Monorepo 不用把整个仓库拖下来。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-12-12
publishedAt: 2026-12-12
tags: [git, monorepo, 效率]
draft: true
---

## 操作

```bash
git clone --filter=blob:none --no-checkout https://...   # 只拉元数据
cd repo
git sparse-checkout init --cone
git sparse-checkout set apps/web packages/ui    # 只要这两个目录
git checkout main
```

## 注意事项

- `--filter=blob:none`（blobless clone）与 sparse-checkout 是黄金搭档，大仓库省流量省时。
- 已实测：本机临时仓库 sparse-checkout 只检出指定目录。
