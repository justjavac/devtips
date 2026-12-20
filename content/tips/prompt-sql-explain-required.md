---
title: '提示词：分析慢 SQL 必须同时提供表结构与 EXPLAIN'
slug: prompt-sql-explain-required
summary: '只贴 SQL 让 AI 调优容易瞎猜索引，附上建表语句与执行计划才靠谱。'
category: prompting
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2026-08-17
publishedAt: 2026-08-17
tags: ['prompt', 'SQL', '性能']
draft: true
---

## 操作

给 AI 调优 SQL 的完整输入模板：

```text
数据库：PostgreSQL 16（或 MySQL 8.0，写清版本）
目标：优化下面这条慢查询（当前耗时约 X ms，表约 N 行）

【SQL】
（贴 SQL）

【建表语句与已有索引】
（贴 CREATE TABLE 和 CREATE INDEX）

【EXPLAIN ANALYZE 输出】
（贴真实执行计划，去掉敏感字面量）
```

## 注意事项

- **没有 EXPLAIN 执行计划时，让 AI 只能给"可能原因"，不能直接猜索引方案。**
- 生产环境执行 `EXPLAIN ANALYZE`（会真跑 SQL）前注意对写操作只跑 EXPLAIN。
