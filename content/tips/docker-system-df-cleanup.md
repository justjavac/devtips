---
title: 'Docker 吃硬盘：system df 查占用与安全清理'
slug: docker-system-df-cleanup
summary: '先看各类镜像/容器/卷占多少 GB，再精准清理悬空镜像和构建缓存。'
category: dev-basics
tools: ['docker']
toolVersion: 'Docker 27+'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['docker', '磁盘清理', '排障']
draft: true
---

## 操作

```bash
docker system df                  # 看镜像/容器/卷/构建缓存占用
docker container prune -f         # 清已停止容器
docker image prune -f             # 只清悬空镜像（无标签无引用）
docker builder prune -f           # 清构建缓存（大头）
```

## 注意事项

- **慎用 `docker system prune -a --volumes`**：`-a` 会删掉没被运行容器使用的镜像，`--volumes` 会删未挂载的数据卷（可能包含数据库数据）！
- 验证方式：本机未安装 Docker，命令语法按官方文档核对。
