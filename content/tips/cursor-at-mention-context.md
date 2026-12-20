---
title: 'Cursor：用 @ 精确指定上下文，别整库乱塞'
slug: cursor-at-mention-context
summary: '对话里 @Files / @Folders 只喂相关文件，回答更聚焦也更省额度。'
category: ai-tools
tools: ['cursor']
toolVersion: 'Cursor 0.45+'
verifiedAt: 2026-02-04
publishedAt: 2026-02-04
tags: ['cursor', '上下文', 'AI编程']
draft: true
---

## 操作

在 Cursor 对话框输入 `@`：

- `@文件名`：把指定文件完整加入上下文；
- `@Folders`：把某个目录作为参考范围；
- `@Docs`：引用已索引的库文档；
- `@Code`：只引用选中的代码片段而不是整个文件。

## 注意事项

- `@` 引用的是当前上下文，不是"永久记住"——开新对话要重新指定。
- 验证方式：官方功能与文档核对。
