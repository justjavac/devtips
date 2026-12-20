---
title: 'TRAE：用文档与代码片段喂给 AI 做参考'
slug: trae-workspace-docs-reference
summary: '在对话里引用项目内接口文档/原型文件，比口述需求准确得多。'
category: ai-tools
tools: ['trae']
toolVersion: 'TRAE 国内版'
verifiedAt: 2026-03-17
publishedAt: 2026-03-17
tags: ['trae', '上下文', 'AI编程']
draft: true
---

## 操作

在 TRAE 对话输入框里使用引用功能：

1. 直接 `@` 选择项目里的接口说明文档（Markdown / JSON）；
2. 把线上接口返回的一段脱敏示例 JSON 贴进去，要求"严格按这个结构写 TS 类型与解析函数"；
3. 生成后让它对照示例检查字段可空性。

## 注意事项

- 贴第三方接口示例前记得去掉 `Authorization` 与手机号等敏感字段。
- 本机已安装 TRAE 客户端，具体面板入口名称以当前版本为准。
