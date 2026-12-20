---
title: "Git：git revert 安全撤销已推送的提交"
slug: git-revert
summary: "revert 生成一个反向提交来撤销改动，不改写历史，已 push 也能放心用。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-09-11
publishedAt: 2026-09-11
tags: [git, 工作流, 救急]
draft: true
---

## 操作

```bash
git revert HEAD              # 撤销最近一次提交
git revert a1b2c3d           # 撤销指定提交
git revert a1b2c3d..e4f5g6h  # 撤销一段提交
```

## 注意事项

- 与 `reset` 的区别：revert 新增提交、保留完整历史，团队协作已推送的提交用 revert。
- 已实测：本机临时仓库 revert 后文件恢复原状。
