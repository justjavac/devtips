---
title: 'Docker：一条命令跑起本地服务容器'
slug: docker-run-port-volume
summary: 'docker run -d -p 端口映射 -v 目录挂载，删容器不丢数据的标准姿势。'
category: dev-basics
tools: ['docker']
toolVersion: 'Docker 27+'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['docker', '容器', '入门']
draft: true
---

## 操作

以本地跑 Redis 为例：

```bash
docker run -d --name my-redis -p 6379:6379 -v redis-data:/data redis:7
```

- `-d`：后台运行；
- `-p 宿主机端口:容器端口`：把容器端口映射到本机；
- `-v`：把数据存到命名卷，容器删了数据还在。

查看与停止：

```bash
docker ps
docker logs -f my-redis
docker stop my-redis
```

## 注意事项

- 端口冲突时报 `port is already allocated`，先换左边宿主机端口。
- 验证方式：本机未安装 Docker，命令语法按 Docker 官方 run 参数文档核对。
