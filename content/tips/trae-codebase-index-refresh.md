---
title: 'TRAE：大改动后重建代码库索引'
slug: trae-codebase-index-refresh
summary: '拉取大量新代码后 AI 搜不到新文件？检查工作区索引同步状态。'
category: ai-tools
tools: ['trae']
toolVersion: 'TRAE 国内版'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['trae', '索引', '排障']
draft: true
---

## 操作

当你在 AI 里问"我们项目里 xxx 函数在哪"但它回答"找不到"，而你本地明明能看到时：

1. 确认刚切过分支或刚 `git pull` 拉了大量新文件——索引可能还没更新完；
2. 打开编辑器左下角的索引/工作区同步状态图标查看进度；
3. 等同步完成后再搜；仍不行则在 TRAE 设置里手动触发"重建索引"。

## 注意事项

- 确认项目目录没有被 `.gitignore` 或编辑器排除规则挡住索引。
- 本机已安装 TRAE 客户端，具体图标位置以当前版本界面为准。
