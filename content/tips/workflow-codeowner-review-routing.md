---
title: 'AI 工作流：跨模块改动自动分配对应 Reviewer'
slug: workflow-codeowner-review-routing
summary: '用 CODEOWNERS 文件自动给 PR 拉人，AI 写的代码也按业务归属审查。'
category: workflow
tools: []
toolVersion: 'GitHub'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['GitHub', 'code-review', '协作']
draft: true
---

## 操作

在仓库根（或 `.github/`）新建 `CODEOWNERS`：

```text
# 路径模式          负责人
*                   @org/core-team
/src/payments/      @org/payments-team
/content/           @org/content-team
*.md                @org/docs-team
```

GitHub 在创建 PR 时会按文件路径自动请求对应团队 Review。

## 注意事项

- CODEOWNERS 规则后面的覆盖前面的，把通配最广的规则写在最上面。
- 验证方式：GitHub 官方 CODEOWNERS 匹配规则核对。
