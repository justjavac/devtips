---
title: '上下文：让 AI 先用 grep 定位，再读具体段落'
slug: context-regex-search-before-read
summary: '大仓库里别让 AI 顺序读文件，要求先搜索符号再定点读取周边 50 行。'
category: prompting
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-06-24
publishedAt: 2026-06-24
tags: ['prompt', '上下文', '代码搜索']
draft: true
---

## 操作

给 AI 的探索指令写成两步：

```text
不要通读整个目录。请按以下方式定位：
1. 用 ripgrep / Grep 搜索关键词 `createSession`（限定 --glob "*.ts"）；
2. 只对匹配次数最多的 2 个文件，读取匹配行前后各 40 行；
3. 如果信息还不够，告诉我你还缺哪一部分，不要继续盲目翻文件。
```

## 注意事项

- "先搜后读"比"把目录给我读一遍"节省几十倍的上下文。
- 人自己也一样：仓库太大时善用 `rg 关键词` 定位。
