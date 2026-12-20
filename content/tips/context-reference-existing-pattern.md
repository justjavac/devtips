---
title: '提示词：指定"参照这个已有文件的风格写"'
slug: context-reference-existing-pattern
summary: '直接贴一个仓库内的优秀样板文件，让 AI 对齐命名、错误处理与结构。'
category: prompting
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-04-22
publishedAt: 2026-04-22
tags: ['prompt', '代码风格', '上下文']
draft: true
---

## 操作

> 请先阅读 `src/services/userService.ts` 作为团队代码样板，然后参照它的结构（目录分层、错误抛出方式、日志格式、返回类型）新建 `orderService.ts` 实现订单创建。保持代码风格 100% 一致，不要引入样板里没有的写法。

## 注意事项

- 选样板要选"写得好的"，别把偶然凑活的临时脚本当模板。
- 对新人/新仓库，这比写 50 条代码规范文档更有效。
