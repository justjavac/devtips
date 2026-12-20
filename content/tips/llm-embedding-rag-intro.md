---
title: 'RAG 最小原理：先检索相关片段再交给模型回答'
slug: llm-embedding-rag-intro
summary: 'RAG = 检索增强生成，核心价值是让模型回答你私有文档里有的内容。'
category: llm-dev
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2025-11-06
publishedAt: 2025-11-06
tags: ['LLM', 'RAG', '入门']
draft: true
---

## 操作

最小 RAG 流程分四步：

1. **切分（Chunking）**：把长文档切成 300~800 字的小段，段与段之间留 10% 重叠；
2. **向量化（Embedding）**：用 Embedding 模型把每段转成向量存向量库；
3. **检索（Retrieve）**：用户提问也转向量，取最相近的 Top 3~5 段；
4. **生成（Generate）**：把这几段原文 + 用户问题一起塞进 Prompt 让模型回答，要求附来源。

## 注意事项

- RAG 效果差时，八成是**切分太碎或检索没找对段落**，而不一定是生成模型不行。
