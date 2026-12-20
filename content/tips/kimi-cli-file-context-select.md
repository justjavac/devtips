---
title: 'Kimi CLI：长文档总结先"分块再合并"'
slug: kimi-cli-file-context-select
summary: '超大日志或文档别一次性硬塞，让 CLI 按模块/段落分批读再汇总。'
category: ai-tools
tools: ['kimi-cli']
toolVersion: 'Kimi CLI 最新版'
verifiedAt: 2026-05-15
publishedAt: 2026-05-15
tags: ['kimi-cli', '上下文', '效率']
draft: true
---

## 操作

处理超长文件（如几百 KB 的日志或 Markdown 文档）时这样下指令：

> 不要一次读整个 `server.log`。先按文件修改时间/行号分块，每次只读 300 行，提取其中的报错与异常状态码写入一个中间摘要文件，最后基于摘要文件汇总根因。

## 注意事项

- 中间摘要落盘成文件，新开会话也能复用。
- 如果只需要特定错误码，优先直接 `Select-String` / `findstr` 精确过滤后再给 AI 看。
