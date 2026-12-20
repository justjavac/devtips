---
title: 'Dockerfile 多阶段构建：镜像体积缩小十倍'
slug: dockerfile-multi-stage-build
summary: '第一阶段编译构建，第二阶段只拷运行产物，不带编译工具链与源码依赖。'
category: dev-basics
tools: ['docker']
toolVersion: 'Docker 27+'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['docker', 'Dockerfile', '优化']
draft: true
---

## 操作

以 Node 静态站点为例：

```dockerfile
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json pnpm-lock.yaml ./
RUN corepack enable && pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

FROM nginx:alpine
COPY --from=build /app/dist /usr/share/nginx/html
```

第二个 `FROM` 开始一个全新的干净镜像，只保留最终需要的静态文件。

## 注意事项

- 构建上下文大的仓库记得配 `.dockerignore`（排除 `node_modules`、`.git`）。
- 验证方式：Dockerfile 多阶段语法按官方规范核对。
