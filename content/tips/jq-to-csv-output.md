---
title: 'jq：把 JSON 数组直接转成 CSV'
slug: jq-to-csv-output
summary: 'jq 的 @csv 格式化一行把 JSON 数组导成标准 CSV 给 Excel 用。'
category: dev-basics
tools: ['jq']
toolVersion: 'jq 1.x'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['jq', 'CSV', 'JSON']
draft: true
---

## 操作

```bash
jq -r '["姓名","邮箱"], (.[] | [.name, .email]) | @csv' users.json > users.csv
```

- `["姓名","邮箱"], (...)`：前半输出表头行，后半每元素输出一行；
- `@csv`：自动处理逗号、引号转义。

## 注意事项

- 加 `-r` 参数很关键，不加 `-r` 时 `@csv` 结果会多套一层引号。
- 验证方式：官方 jq `@csv` 格式规范核对。
