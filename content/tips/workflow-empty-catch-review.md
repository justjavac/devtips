---
title: 'AI 工作流：专门审查"吞异常"与空 catch'
slug: workflow-empty-catch-review
summary: 'AI 最爱写 catch 后什么都不做的"安抚式代码"，评审时重点查这一块。'
category: workflow
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-06-29
publishedAt: 2026-06-29
tags: ['code-review', '异常处理', 'AI工作流']
draft: true
---

## 操作

让 AI 审查 diff 时加专门一节：

```text
请专门检查本次 diff 中的错误处理：
1. 是否存在空 catch 块或只 console.log 后把错误吞掉的代码？
2. 失败的请求/IO 操作是否有超时、重试上限和用户可见的反馈？
3. 抛出的错误是否丢失了原始 cause（如 new Error('失败') 没传 { cause }）？
```

Node 里保留原始错误的写法：

```javascript
try {
  await fs.readFile(path);
} catch (err) {
  throw new Error(`读取配置失败: ${path}`, { cause: err });
}
```

## 注意事项

- 已实测：`new Error(msg, { cause })` 在 Node 26 正常支持 cause 链。
