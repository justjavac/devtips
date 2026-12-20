---
title: 'Claude Code：按作用域管理 MCP 服务器配置'
slug: claude-code-mcp-server-scope
summary: '区分 local、project、user 三种 MCP 作用域，避免把个人 Token 提交进仓库。'
category: agents
tools: ['claude-code']
toolVersion: 'Claude Code 1.x'
verifiedAt: 2026-06-15
publishedAt: 2026-06-15
tags: ['claude-code', 'MCP', '配置']
draft: true
---

## 操作

添加 MCP 服务器时明确指定作用域：

```bash
# 仅自己本项目可用（默认，存在本地）
claude mcp add my-local -- npx -y @example/mcp-server

# 项目共享（写入 .mcp.json，可提交仓库，不要写死密钥）
claude mcp add --scope project shared-docs -- npx -y @example/docs-mcp

# 跨项目个人配置（存在用户目录）
claude mcp add --scope user my-global -- npx -y @example/mcp-server
```

## 注意事项

- `.mcp.json` 里引用环境变量如 `${API_KEY}` 而不是直接填明文 Token。
- 验证方式：官方 MCP 作用域机制与文档核对。
