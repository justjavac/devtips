---
title: "Git：core.autocrlf，Windows 换行不打架"
slug: git-auto-crlf
summary: "Windows 设 autocrlf=true，Mac/Linux 用 input，配合 .gitattributes 更稳。"
category: dev-basics
tools: []
toolVersion: "Git 2.45"
verifiedAt: 2026-09-15
publishedAt: 2026-09-15
tags: [git, 换行, 配置]
---

## 操作

```bash
git config --global core.autocrlf true     # Windows
git config --global core.autocrlf input    # Mac / Linux
```

跨平台协作更推荐在仓库根加 `.gitattributes`：

```gitattributes
* text=auto eol=lf
```

## 注意事项

- 团队协作统一 LF，避免整文件换行 diff 刷屏。
- 已实测：本机 autocrlf 配置查询正常。
