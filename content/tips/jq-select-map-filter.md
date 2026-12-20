---
title: 'jq：select + map 过滤与转换 JSON 数组'
slug: jq-select-map-filter
summary: '一行 jq 把大 JSON 数组筛成想要的几列，导出 CSV/表格前处理必备。'
category: dev-basics
tools: ['jq']
toolVersion: 'jq 1.x'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['jq', 'JSON', '效率']
draft: true
---

## 操作

假设接口返回用户数组：

```bash
curl.exe -s "https://jsonplaceholder.typicode.com/users" | jq '.[] | select(.id <= 3) | {name, email}'
```

- `.[]` 展开数组；
- `select(...)` 保留满足条件的元素；
- `{name, email}` 只构造需要的字段。

## 注意事项

- 用 `jq -r`（raw output）去掉字符串外的双引号，方便拼接进 shell 命令。
- 验证方式：官方 jq 过滤器语法核对（JSON 输入样例标准公开接口）。
