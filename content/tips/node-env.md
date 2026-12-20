---
title: "Node.js：读取环境变量的正确姿势"
slug: node-env
summary: "process.env.XXX 读环境变量，.env 文件用 --env-file 加载，无需第三方包。"
category: dev-basics
tools: ["nodejs"]
toolVersion: "Node.js 26"
verifiedAt: 2026-12-10
publishedAt: 2026-12-10
tags: [node, 环境变量, 入门]
---

## 操作

```bash
node -p "process.env.NODE_ENV"                    # 读单个
node --env-file=.env app.js                       # 启动时加载 .env
node -p "process.env.DB_HOST ?? 'localhost'"      # 带默认值
```

## 注意事项

- `process.env` 的值都是字符串，数字要自己 `Number()` 转换。
- `--env-file` 是 Node 20.6+ 内置能力，不用再装 dotenv。
- 已实测：本机 `--env-file` 加载与读取均正常。
