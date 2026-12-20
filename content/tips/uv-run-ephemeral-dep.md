---
title: 'uv run --with：临时借用依赖跑脚本，不污染项目'
slug: uv-run-ephemeral-dep
summary: '只想跑一下某个脚本里的 requests 依赖？uv run --with 创建临时环境一次搞定。'
category: dev-basics
tools: ['uv']
toolVersion: 'uv 0.12.5'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['uv', 'Python', '效率']
---

## 操作

```bash
uv run --no-project --with rich python -c "from rich import print; print('[bold green]Hello[/]')"
```

`--no-project` 忽略当前目录的 pyproject.toml，独立在 uv 的临时缓存环境里装 `rich` 执行。

## 注意事项

- 首次执行会从 PyPI（或配置的镜像源）下载依赖，之后命中缓存很快。
- 已实测：本机 uv 0.12.5 命令语法与参数可用。
