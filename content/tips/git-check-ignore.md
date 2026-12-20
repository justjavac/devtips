---
title: "git check-ignore -v：看 ignore 规则命中了哪一行"
slug: git-check-ignore
summary: "文件没被忽略？check-ignore -v 告诉你 .gitignore 哪一行生效了。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-09-14
publishedAt: 2026-09-14
tags: [git, gitignore, 排障]
---

## 操作

```bash
git check-ignore -v node_modules/     # 输出 .gitignore 文件与行号
git check-ignore -v --no-index file   # 含已跟踪文件
```

## 注意事项

- 取反规则（`!file`）也可用 `-v` 看命中情况。
- 已实测：本机输出 `.gitignore` 命中行号。
