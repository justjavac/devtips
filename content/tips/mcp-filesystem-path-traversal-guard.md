---
title: 'MCP 文件系统工具必须防路径穿越（../）'
slug: mcp-filesystem-path-traversal-guard
summary: '限制访问目录时用 path.resolve 判断前缀，并注意兄弟目录前缀误匹配陷阱。'
category: agents
tools: ['nodejs']
toolVersion: 'Node.js 26'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['MCP', '安全', 'Node']
draft: true
---

## 操作

典型错误：`resolved.startsWith(rootDir)`——`C:\data` 会匹配到 `C:\data-evil`！

正确做法用 `path.relative` 判断：

```javascript
import path from 'node:path';

export function safeResolve(rootDir, userPath) {
  const resolved = path.resolve(rootDir, userPath);
  const rel = path.relative(rootDir, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`禁止访问工作区以外的路径: ${userPath}`);
  }
  return resolved;
}
```

## 注意事项

- 严格安全场景下还要考虑符号链接（symlink）逃逸，必要时配合 `fs.realpathSync` 二次校验。
- 已实测：本机测试 `../outside` 被拒绝、子目录文件正常通过、`data-evil` 兄弟目录被正确拦截。
