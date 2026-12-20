---
title: 'Docker Compose：一个 yaml 编排应用和数据库'
slug: docker-compose-quickstart
summary: 'docker compose up -d 一键拉起一整套开发环境，配置文件进仓库团队通用。'
category: dev-basics
tools: ['docker']
toolVersion: 'Docker Compose v2'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['docker', 'compose', '入门']
draft: true
---

## 操作

示例 `compose.yaml`：

```yaml
services:
  db:
    image: postgres:16
    environment:
      POSTGRES_PASSWORD: devpass
    ports:
      - "5432:5432"
    volumes:
      - pgdata:/var/lib/postgresql/data
volumes:
  pgdata:
```

启动 / 看日志 / 停止：

```bash
docker compose up -d
docker compose logs -f db
docker compose down
```

## 注意事项

- 新版命令是 `docker compose`（空格），旧版 `docker-compose`（横杠）已逐渐淘汰。
- 验证方式：compose YAML 语法与官方配置项核对。
