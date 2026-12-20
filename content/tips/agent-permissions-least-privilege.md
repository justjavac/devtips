---
title: '多 Agent 协作：给子代理最小工具权限'
slug: agent-permissions-least-privilege
summary: '只做代码审查的子代理只给 Read/Grep 权限，不给 Write 和 Bash 删除权限。'
category: agents
tools: []
toolVersion: '通用 Agent 平台'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['Agent', '安全', '多Agent']
draft: true
---

## 操作

按角色收敛工具集：

| 子代理角色 | 建议开放工具 | 禁给 |
| --- | --- | --- |
| 代码探索 / 检索 | 读文件、Grep、Glob | 写文件、执行终端命令 |
| 代码审查 | 读文件、只读 git diff | 修改文件、提交 |
| 单元测试生成 | 写测试文件、跑指定测试命令 | 改业务源码、网络请求 |
| 发布运维 | 查看状态命令 | 直接部署生产、删除数据 |

## 注意事项

- 最小权限比"在 prompt 里叮嘱它别乱改"可靠得多——提示词会被绕过，工具白名单不会。
