---
title: 'AI 工作流：用"变异思维"检验测试是否真有效'
slug: workflow-mutation-thinking-review
summary: '让 AI 故意改坏一行代码看测试会不会红，验证测试不是摆设。'
category: workflow
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['测试', '质量', 'AI工作流']
draft: true
---

## 操作

测试写完后发这条提示词：

> 请做"变异检验"：在不保留改动的前提下，针对刚才的 `discount.ts` 临时制造 3 个典型逻辑错误（如把 `<` 改成 `<=`、把乘法改成加法、把默认值改掉），每改一处运行一次测试。如果 3 处改动中测试没有报错，请补充测试用例把这个漏洞堵上。完成后恢复原文件。

## 注意事项

- 要求它在 git 干净工作区操作，或结束后 `git checkout --` 还原被测文件。
- 专业工具可用 Stryker 等变异测试框架自动化这一过程。
