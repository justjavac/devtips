---
title: 'Claude Code：主动使用 /compact 压缩上下文'
slug: claude-code-compact-context
summary: '长任务中途输入 /compact 带重点提示压缩历史，节省窗口保持准确率。'
category: ai-tools
tools: ['claude-code']
toolVersion: 'Claude Code 1.x'
verifiedAt: 2026-08-03
publishedAt: 2026-08-03
tags: ['claude-code', '上下文', '效率']
draft: true
---

## 操作

在一个任务完成一个阶段后，输入：

```text
/compact 重点保留：当前正在修改的文件列表、未解决的编译报错、用户明确的约束条件
```

不带参数的 `/compact` 会自动总结全部对话；带上重点提示能让总结更贴合你关心的部分。

## 注意事项

- 彻底换任务时直接 `/clear` 清空开新会话，比重压历史更干净。
- 验证方式：Claude Code 内置命令与官方文档核对。
