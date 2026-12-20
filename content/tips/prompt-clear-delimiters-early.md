---
title: '提示词入门：把指令和素材分开写'
slug: prompt-clear-delimiters-early
summary: '别把自己的要求和要处理的文本揉在一段话里，用空行或引号分开。'
category: prompting
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2025-10-19
publishedAt: 2025-10-19
tags: ['prompt', '入门', '效率']
draft: true
---

## 操作

差的写法：

> 帮我把这段话改得客气点你们这个产品怎么回事一直闪退

好的写法：

> 请把下面这段用户反馈改写得礼貌、专业，保留核心问题（闪退），不超过 50 字：
> """你们这个产品怎么回事一直闪退"""

## 注意事项

- 当原文里含有命令性句子（"你必须……"）时，尤其要用分隔符把"你的指令"和"素材"分开。
