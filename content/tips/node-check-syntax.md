---
title: "Node.js：--check 只查语法不执行"
slug: node-check-syntax
summary: "node --check app.js 只解析语法，提交前检查脚本有没有写错括号。"
category: dev-basics
tools: ["nodejs"]
toolVersion: "Node.js 26"
verifiedAt: 2026-10-24
publishedAt: 2026-10-24
tags: [node, 入门, 排障]
---

## 操作

```bash
node --check app.js      # 语法有错退出码非 0，不执行任何代码
```

## 注意事项

- 只检查语法，不检查未定义变量等运行时错误。
- 适合放进 pre-commit 快速扫一遍 .js 文件。
- 已实测：本机语法正确/错误文件均按预期返回。
