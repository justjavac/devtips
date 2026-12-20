---
title: 'Cursor：用 .cursorignore 屏蔽无关目录'
slug: cursor-gitignore-ai-exclude
summary: '配置 .cursorignore 让 AI 索引忽略大文件、生成物与敏感文件，省 token 防泄密。'
category: ai-tools
tools: ['cursor']
toolVersion: 'Cursor 0.45+'
verifiedAt: 2026-05-08
publishedAt: 2026-05-08
tags: ['cursor', '上下文', '安全']
draft: true
---

## 操作

在项目根目录创建 `.cursorignore`（语法同 `.gitignore`）：

```text
dist/
build/
*.min.js
package-lock.json
pnpm-lock.yaml
secrets/
.env
```

## 注意事项

- 像 pnpm-lock.yaml 这类大文件不需要 AI 通读，屏蔽后可减少噪音。
- `.env`、证书私钥建议直接列入，避免被当作上下文发给云端。
- 验证方式：官方忽略文件机制与文档核对。
