---
title: "jq：命令行处理 JSON 的瑞士军刀"
slug: jq-windows
summary: "jq 过滤、提取、格式化 JSON，curl 配合 jq 查接口数据。"
category: dev-basics
tools: ["jq"]
toolVersion: "jq 1.x"
verifiedAt: 2026-09-26
publishedAt: 2026-09-26
tags: [工具, json, 效率]
draft: true
---

## 操作

```bash
winget install jqlang.jq
curl.exe -s https://api.github.com/users/justjavac | jq .login
```

- `.items[] | select(.state == "open")` 过滤；
- 没装 jq 时用 Node `node -e` 也能处理 JSON（本站另篇）。

## 注意事项

- Windows 安装后重开终端即可。
- 文档级验证。
