---
title: 'Windsurf：终端报错一键送入 Cascade 排查'
slug: windsurf-terminal-error-context
summary: '终端跑命令出错后直接在 Cascade 里引用终端输出，省去手动复制。'
category: ai-tools
tools: ['windsurf']
toolVersion: 'Windsurf 最新版'
verifiedAt: 2026-07-11
publishedAt: 2026-07-11
tags: ['windsurf', '终端', '排障']
draft: true
---

## 操作

在 Windsurf 集成终端遇到报错时：

1. 选中报错文本块或打开 Cascade 输入框点击上下文引用；
2. 附上运行该命令前你刚执行的操作（例如刚升级了依赖或切换了 Node 版本）；
3. 让 AI 先解释根因再给修复命令，修复命令执行前先确认路径。

## 注意事项

- 选终端文本时避免把提示符路径、无关的进度条全选进去。
- 验证方式：官方终端上下文功能核对。
