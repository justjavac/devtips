---
title: '远程 MCP（HTTP）与本地 stdio 怎么选'
slug: mcp-remote-http-vs-stdio
summary: '本地文件/系统操作选 stdio；团队共享、云端服务接入选远程 HTTP MCP。'
category: agents
tools: []
toolVersion: 'MCP Streamable HTTP'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['MCP', 'HTTP', '架构']
draft: true
---

## 操作

| 维度 | stdio 本地 MCP | 远程 Streamable HTTP MCP |
| --- | --- | --- |
| 运行方式 | 客户端拉起本地子进程 | 独立运行的服务端服务 |
| 鉴权 | 本机环境变量/凭据 | HTTP Header / OAuth Token |
| 适用 | 本地文件、git、本地数据库 | SaaS（GitHub/Notion/Linear）、团队共享知识库 |

配置远程 MCP 时 `url` 指向 `https://...` 端点，鉴权头按平台要求传入 `Authorization: Bearer <token>`。

## 注意事项

- 远程 MCP 意味着你的数据会发送给第三方服务端，涉密内容先确认合规。
- 验证方式：MCP 传输规范核对。
