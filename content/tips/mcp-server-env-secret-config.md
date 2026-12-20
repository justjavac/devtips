---
title: 'MCP 配置里怎么安全传环境变量密钥'
slug: mcp-server-env-secret-config
summary: 'mcp.json 用 env 字段或 ${VAR} 环境变量插值传 Key，别把密钥写进 args。'
category: agents
tools: []
toolVersion: 'MCP JSON 配置'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['MCP', '安全', '配置']
draft: true
---

## 操作

推荐通过 `env` 对象注入密钥（避免密钥出现在进程列表命令行参数里）：

```json
{
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": {
        "GITHUB_PERSONAL_ACCESS_TOKEN": "你的Token"
      }
    }
  }
}
```

团队共享的 `.mcp.json` 则写 `${GITHUB_TOKEN}` 并从本机环境变量读取（以客户端支持的插值语法为准）。

## 注意事项

- 为什么不用 `args` 传 Token？因为命令行参数对本机其他用户执行 `ps` / `Get-CimInstance` 可见。
- 验证方式：MCP env 配置机制与进程参数可见性原理核对。
