---
title: "开发环境自检清单：装完工具跑一遍"
slug: dev-env-checklist
summary: "git/node/python/winget 各跑一条命令，新电脑装机自检一分钟完成。"
category: dev-basics
tools: []
toolVersion: "Windows 11"
verifiedAt: 2026-09-30
publishedAt: 2026-09-30
tags: [windows, 开发环境, 效率]
draft: true
---

## 操作

```bat
git --version
node --version
python --version
winget --version
wsl --status
```

全部有正常输出即环境就绪；哪条报"不是内部命令"就按 PATH 排查（本站另篇）。

## 注意事项

- 建议把自检命令存成 `check-env.bat` 放桌面。
- 已实测：本机全部通过。
