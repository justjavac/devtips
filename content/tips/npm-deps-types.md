---
title: "npm：dependencies 与 devDependencies 的分界"
slug: npm-deps-types
summary: "运行要用的放 dependencies，构建测试用的放 devDependencies，生产体积才小。"
category: dev-basics
tools: []
toolVersion: "npm 11"
verifiedAt: 2026-10-22
publishedAt: 2026-10-22
tags: [npm, 入门, 依赖管理]
draft: true
---

## 操作

| 字段 | 放什么 | 安装方式 |
| --- | --- | --- |
| `dependencies` | 线上运行必需（框架、库） | `npm install <pkg>` |
| `devDependencies` | 构建/测试工具（vite、jest、eslint） | `npm install -D <pkg>` |
| `peerDependencies` | 宿主库要求的版本（插件声明用） | 手动声明 |

## 注意事项

- `npm ci --omit=dev` 只装生产依赖，部署镜像能小一大截。
- 已实测：本仓库依赖分类正常读取。
