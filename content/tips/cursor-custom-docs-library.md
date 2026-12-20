---
title: 'Cursor：添加自定义库文档到 @Docs'
slug: cursor-custom-docs-library
summary: '把公司内网组件库或第三方库的文档链接加进 Cursor Docs，AI 回答不再用过时 API。'
category: ai-tools
tools: ['cursor']
toolVersion: 'Cursor 1.x'
verifiedAt: 2026-07-08
publishedAt: 2026-07-08
tags: ['cursor', 'Docs', '上下文']
draft: true
---

## 操作

在 Cursor Settings → Features → Docs 中添加文档：

1. 填入官方文档根 URL（工具会抓取索引）或内网静态文档站点地址；
2. 对话时用 `@Docs 你的文档名` 引用；
3. 如果文档结构特殊（如 Storybook），也可以直接把关键 `.mdx` 或接口定义文件拖到对话里引用。

## 注意事项

- 内网文档需要本机网络能访问；抓取失败的页面可手动贴 Markdown 片段。
- 验证方式：官方 Docs 功能与文档核对。
