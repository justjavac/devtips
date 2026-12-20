---
title: 'Function Calling 到底是什么：模型并不会自己执行代码'
slug: function-calling-concept-intro
summary: '模型只输出"我想调用某函数和参数 JSON"，真正执行函数的是你的程序。'
category: llm-dev
tools: []
toolVersion: '通用 LLM API'
verifiedAt: 2025-12-03
publishedAt: 2025-12-03
tags: ['LLM', 'function-calling', '入门']
draft: true
---

## 操作

一句话记住流程：

1. 你把**可用函数清单（名称/说明/参数 Schema）**连同用户问题发给模型；
2. 模型返回一条特殊消息："请调用 `get_weather`，参数 `{"city":"北京"}`"；
3. **你的代码**执行这个函数，把结果作为新消息发回模型；
4. 模型拿到结果，组织成自然语言回复用户。

## 注意事项

- 因为执行发生在你的环境里，所以你有机会在执行前做参数校验、权限审批和沙箱隔离。
