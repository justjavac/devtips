---
title: '上下文窗口（Context Window）到底是什么'
slug: context-window-basics
summary: '模型一次能看到的 token 总量，输入历史 + 输出回复加起来不能超限。'
category: llm-dev
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2025-10-22
publishedAt: 2025-10-22
tags: ['LLM', '上下文', '入门']
draft: true
---

## 操作

上下文窗口就像一个固定容量的"桌面"：

- 你的 system prompt、工具定义、之前所有对话、贴的文件都在桌面占位置；
- 模型生成的**回复**也要占用剩余空间；
- 塞满后的表现不是报错，而是**最早的内容被悄悄挤出去**（或被压缩总结）。

## 注意事项

- 窗口大不等于模型对窗口里每个细节都记得一样清楚，重点信息放最后说更稳。
