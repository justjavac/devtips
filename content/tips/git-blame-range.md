---
title: "Git：git blame -L 只看指定行，大文件 blame 不刷屏"
slug: git-blame-range
summary: "git blame -L 起始,结束 文件，只 blame 关心的那几行，大文件也能秒出。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-11-16
publishedAt: 2026-11-16
tags: [git, blame, 效率]
draft: true
---

## 操作

```bash
git blame -L 40,60 src/app.ts       # 只看第 40~60 行
git blame -L 40,+20 src/app.ts      # 从第 40 行起往后 20 行
git blame -w -C -C src/app.ts       # 忽略空白 + 追踪跨文件搬移
```

配合编辑器行号定位：先 `git log -S` 找到大致提交，再 `-L` 精确到行看是谁、哪次提交改的。

## 注意事项

- `-w` 忽略空白差异：被格式化重排过的文件，blame 仍能指向真正的逻辑修改。
- `-C -C` 追踪从别的文件搬来的代码块，大仓库较慢，按需开启。
- 已实测：`git blame -L 1,3 AGENTS.md` 正常输出前三行的提交与作者。
