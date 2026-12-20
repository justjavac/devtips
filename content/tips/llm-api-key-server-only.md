---
title: 'API Key 管理：服务端用，永远别打进前端 bundle'
slug: llm-api-key-server-only
summary: '前端页面直接调 LLM API 会把密钥暴露给所有人，必须经由后端中转。'
category: llm-dev
tools: []
toolVersion: '通用'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['LLM', '安全', 'APIKey']
draft: true
---

## 操作

- 浏览器端（Vite/Rsbuild）环境变量带 `VITE_` / `PUBLIC_` 前缀的，都会**明文打进 JS 文件**——谁打开 F12 都能拿到；
- 正确结构：浏览器 → 你自己的后端接口 `/api/chat` → 后端读取环境变量 `OPENAI_API_KEY` 调模型。

本地开发用 Node 原生 `--env-file` 加载密钥文件：

```bash
node --env-file=.env server.js
```

## 注意事项

- `.env` 必须加进 `.gitignore`，`.env.example` 里只写占位符。
- 已实测：本机 Node `--env-file` 加载环境变量正常。
