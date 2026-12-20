---
title: "npm：npm view，装包前先看版本与体积"
slug: npm-view
summary: "npm view 包名 version/versions/time 查发布记录，装前避坑。"
category: dev-basics
tools: []
toolVersion: "npm 11"
verifiedAt: 2026-09-19
publishedAt: 2026-09-19
tags: [npm, 依赖管理, 效率]
draft: true
---

## 操作

```bash
npm view react version          # 最新版本
npm view react versions --json  # 全部历史版本
npm view react time --json      # 最近发布时间，判断是否停更
npm view 包名 dependencies       # 装它会带哪些依赖
```

## 注意事项

- 多年未更新 + 依赖众多的包慎装。
- 已实测：本机 npm view 返回版本信息正常。
