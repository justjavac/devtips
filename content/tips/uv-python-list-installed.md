---
title: 'uv：查看与管理本机 Python 解释器'
slug: uv-python-list-installed
summary: 'uv python list 列出本机已有与可下载的 Python 版本，一条命令装任意版本。'
category: dev-basics
tools: ['uv']
toolVersion: 'uv 0.12.5'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['uv', 'Python', '版本管理']
draft: true
---

## 操作

```bash
uv python list --only-installed   # 只看本机已装
uv python install 3.12            # 装指定版本（不占管理员权限）
```

## 注意事项

- uv 管理的 Python 与用户系统 Python 可以并存，不会覆盖官方安装器装的版本。
- 已实测：本机 `uv python list --only-installed` 正常列出 Python 3.13。
