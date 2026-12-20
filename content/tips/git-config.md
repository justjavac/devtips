---
title: "Git：git config 常用配置，一次设好终身受用"
slug: git-config
summary: "git config --global 设身份、默认分支、pull 行为，user.name/email 是必填项。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-10-07
publishedAt: 2026-10-07
tags: [git, 配置, 入门]
draft: true
---

## 操作

```bash
git config --global user.name "你的名字"
git config --global user.email "you@example.com"
git config --global init.defaultBranch main
git config --global core.autocrlf true    # Windows 换行兼容
git config --list --show-origin           # 查看全部配置来源
```

## 注意事项

- 项目级配置（去掉 --global，在仓库内执行）覆盖全局。
- 已实测：本机 config 读写与 --list 输出正常。
