---
title: 'MCP 工具命名规范：动词开头、风格统一'
slug: mcp-tool-naming-convention
summary: '工具名写成 get_user / search_issues 这种动宾结构，模型选择准确率更高。'
category: agents
tools: []
toolVersion: 'MCP 规范'
verifiedAt: 2025-12-19
publishedAt: 2025-12-19
tags: ['MCP', '设计', '工具']
draft: true
---

## 操作

推荐命名法：

- 用 `snake_case`（下划线风格），如 `get_issue`、`create_comment`、`list_pull_requests`；
- 动宾结构清晰表达动作与对象；
- 多个相关服务集成在一个 Server 里时加前缀防冲突，如 `jira_search_issues`、`gh_search_issues`。

## 注意事项

- 避免含糊名字如 `do_thing`、`query2`、`handle`，模型靠名字做初筛。
