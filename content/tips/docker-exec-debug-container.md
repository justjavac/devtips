---
title: 'Docker：进入正在运行的容器排查问题'
slug: docker-exec-debug-container
summary: 'docker exec -it 进容器交互 shell，配合 docker inspect 查 IP 与环境变量。'
category: dev-basics
tools: ['docker']
toolVersion: 'Docker 27+'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['docker', '排障', '进阶']
draft: true
---

## 操作

```bash
docker exec -it 容器名 sh          # Alpine 镜像常用 sh；普通 Debian 可 bash
docker exec -it 容器名 bash
docker inspect 容器名 --format "{{.NetworkSettings.IPAddress}}"
```

## 注意事项

- `docker exec` 执行的进程如果退出，不会影响容器主进程（PID 1）运行。
- 容器一退就循环重启时，用 `docker logs --tail 50 容器名` 先看启动报错。
- 验证方式：本机未安装 Docker，命令语法按官方文档核对。
