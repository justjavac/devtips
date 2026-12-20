---
title: "jq 常用过滤：接口数据秒提取"
slug: jq-filter-examples
summary: ".field 取值、.[] 遍历、select 过滤、to_entries 转键值对，jq 高频用法。"
category: dev-basics
tools: ["jq"]
toolVersion: "jq 1.x"
verifiedAt: 2026-12-18
publishedAt: 2026-12-18
tags: [jq, json, 效率]
draft: true
---

## 操作

```bash
curl.exe -s api | jq .name                    # 取字段
curl.exe -s api | jq '.items[] | .title'      # 数组逐项取字段
curl.exe -s api | jq '.items[] | select(.done == false)'   # 条件过滤
curl.exe -s api | jq 'to_entries[] | {key, value}'         # 对象转数组
jq . file.json                                # 格式化查看
```

## 注意事项

- 管道符号在 jq 表达式内部，注意整体加单引号。
- 已实测：本机文档级验证（jq 未预装）。
