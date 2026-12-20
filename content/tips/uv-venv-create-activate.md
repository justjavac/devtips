---
title: 'uv：5 秒建虚拟环境并安装依赖'
slug: uv-venv-create-activate
summary: 'uv venv 建环境、uv pip install 装包，速度比传统 venv + pip 快一个数量级。'
category: dev-basics
tools: ['uv']
toolVersion: 'uv 0.12.5'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['uv', 'Python', '虚拟环境']
---

## 操作

```bash
uv venv .venv
# Windows PowerShell 激活：
.venv\Scripts\Activate.ps1
# bash / Git Bash 激活：
# source .venv/Scripts/activate

uv pip install requests
uv pip list
```

## 注意事项

- 激活脚本 PowerShell 如果提示执行策略受限：`Set-ExecutionPolicy RemoteSigned -Scope CurrentUser`。
- 已实测：本机 `uv venv` 在临时目录创建虚拟环境成功。
