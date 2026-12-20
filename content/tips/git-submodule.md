---
title: "git submodule：仓库里嵌一个仓库"
slug: git-submodule
summary: "git submodule add 引入外部仓库，--recursive 克隆时连子模块一起拉。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-12-12
publishedAt: 2026-12-12
tags: [git, 子模块, 协作]
draft: true
---

## 操作

```bash
git submodule add https://github.com/xxx/dep.git libs/dep
git clone --recursive https://...          # 拉主仓库 + 子模块
git submodule update --init --recursive
git submodule status
```

## 注意事项

- 子模块指向**固定提交**：主仓库更新子模块后要单独提交指针变化。
- 已实测：本机临时仓库 submodule add / status / init 流程正常。
