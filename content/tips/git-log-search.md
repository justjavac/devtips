---
title: "Git：git log -S 搜代码何时被引入或删除"
slug: git-log-search
summary: "git log -S\"关键字\" 沿提交历史搜代码串的引入与删除，比翻 blame 快。"
category: git-github
tools: ["git"]
toolVersion: "Git 2.45"
verifiedAt: 2026-11-16
publishedAt: 2026-11-16
tags: [git, 搜索, 效率]
---

## 操作

```bash
git log -S"函数名" --oneline        # 找这个字符串首次出现/消失的提交
git log -G"正则表达式" --oneline     # 按正则搜 diff 内容
git log -S"apiKey" --all -- src/    # 限定所有分支与路径
```

`-S`（俗称 pickaxe）按"出现次数变化"筛选：只有某次提交让该字符串变多或变少了才列出来；想顺便看具体改动加 `-p`。

## 注意事项

- `-S` 是"数量变化"不是"出现过"：改名重构后旧名字消失的那次提交也会被捞到，正好用来追踪删除。
- 大仓库加 `-- 路径` 限范围，速度快一个量级。
- 已实测：本仓库 `git log -S"verifiedAt" --oneline` 秒出相关提交。
