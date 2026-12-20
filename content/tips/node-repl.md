---
title: "Node.js：裸敲 node 进 REPL，随手试代码"
slug: node-repl
summary: "终端直接输入 node 进入交互式解释器，单行验证语法、试 API 最快。"
category: dev-basics
tools: ["nodejs"]
toolVersion: "Node.js 26"
verifiedAt: 2026-10-24
publishedAt: 2026-10-24
tags: [node, 入门, 效率]
draft: true
---

## 操作

```bash
node            # 进入交互提示符
> [1,2,3].map(x => x * 2)
> process.platform
```

`.exit` 或按两次 `Ctrl + C` 退出。

## 注意事项

- REPL 里顶层 `await` 可用，测异步一行出结果。
- 已实测：本机 REPL 启动与求值正常。
