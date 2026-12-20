---
title: 'Python：标准库 venv 虚拟环境标准流程'
slug: python-venv-basics
summary: 'python -m venv .venv 建隔离环境，避免把包装得到处都是、项目间版本打架。'
category: dev-basics
tools: ['python']
toolVersion: 'Python 3.13'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['Python', '虚拟环境', '入门']
---

## 操作

```bash
py -m venv .venv
.venv\Scripts\Activate.ps1
python -m pip install -U pip
python -m pip list
```

## 注意事项

- `.venv` 加进 `.gitignore`（虚拟环境不进版本库）。
- 不确定当前是否在虚拟环境里，敲 `where python` 看第一个路径是不是 `.venv\Scripts`。
- 已实测：本机 Python 3.13 创建虚拟环境正常。
