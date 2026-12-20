---
title: "Git：git shortlog 一秒出贡献统计"
slug: git-shortlog
summary: "git shortlog -sn 按作者统计提交数，-s 计数 -n 排序，写周报神器。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-11-17
publishedAt: 2026-11-17
tags: [git, 统计, 效率]
draft: true
---

## 操作

```bash
git shortlog -sn                        # 按作者统计提交数
git shortlog -sn --since="2026-01-01"   # 只看今年
git shortlog -sn HEAD~20                # 最近 20 个提交的范围
```

注意：裸 `git shortlog` 在终端里默认从 stdin 读，看起来像卡死——加 `HEAD` 或范围参数就好了。

## 注意事项

- `-s` 只计数、`-n` 按数量排序、`-e` 连邮箱一起显示。
- 同一个人用不同邮箱提交会被算成两行，用 `.mailmap` 文件合并。
- 已实测：本仓库 `git shortlog -sn HEAD~20` 正常输出作者统计。
