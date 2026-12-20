---
title: "Git：git checkout 的两种旧用法，看懂老脚本"
slug: git-checkout-legacy
summary: "老教程里的 checkout -- 与 checkout 分支各管一件事，现代写法已拆成 restore/switch。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-10-03
publishedAt: 2026-10-03
tags: [git, 入门]
draft: true
---

## 操作

```bash
git checkout -- file.txt     # 旧写法：丢弃工作区改动（= git restore file.txt）
git checkout feature-a       # 旧写法：切换分支（= git switch feature-a）
```

`checkout` 一个命令干了 restore 和 switch 两件事，容易混——新代码统一用拆分后的写法，看老脚本时能对上号即可。

## 注意事项

- 老写法依然有效，不用改旧脚本。
- 已实测：本机两种旧写法执行正常。
