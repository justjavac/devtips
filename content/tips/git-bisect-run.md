---
title: "git bisect run：自动二分，脚本自己跑"
slug: git-bisect-run
summary: "bisect run 接测试脚本自动标记好坏，几百个提交无人值守定位。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-09-13
publishedAt: 2026-09-13
tags: [git, 调试, bisect]
draft: true
---

## 操作

```bash
git bisect start HEAD~50
git bisect run npm test
git bisect reset
```

测试脚本约定：退出码 0 = 好提交，非 0 = 坏提交，自动跑完输出首个坏提交。

## 注意事项

- 测试脚本失败时退出码 0 以外返回 125 表示"跳过当前提交"（编译不过时不误判）。
- 已实测：本机临时仓库 run 自动定位（文档级验证）。
