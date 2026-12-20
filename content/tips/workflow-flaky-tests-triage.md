---
title: 'AI 工作流：偶发失败测试（Flaky）单独隔离排查'
slug: workflow-flaky-tests-triage
summary: '偶发挂掉的测试先别 rerun 蒙混过关，记录触发条件并设重试边界。'
category: workflow
tools: []
toolVersion: 'Node.js 26'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['测试', 'CI', 'AI工作流']
draft: true
---

## 操作

让 AI 排查 Flaky 测试时规定：

1. 先把测试单独循环跑 20 次统计失败率（带固定 seed 或固定并发数）；
2. 找出对时序/日期/随机数/外部网络的隐式依赖；
3. 修复后同样连跑 50 次全绿才算修好，不接受"重跑 CI 绿了"。

循环验证示例：

```bash
for i in {1..20}; do node --test test/order.test.js || { echo "failed at $i"; break; }; done
```

## 注意事项

- 已实测：本机 bash 循环语法与 node --test 可正常组合执行。
