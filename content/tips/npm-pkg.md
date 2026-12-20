---
title: "npm pkg get/set：命令行改 package.json"
slug: npm-pkg
summary: "npm pkg get 读字段、npm pkg set 写字段，改 package.json 不用开编辑器。"
category: dev-basics
tools: []
toolVersion: "npm 11"
verifiedAt: 2026-12-03
publishedAt: 2026-12-03
tags: [npm, json, 效率]
draft: true
---

## 操作

```bash
npm pkg get name version
npm pkg set scripts.build="rsbuild build"
npm pkg delete scripts.test
```

## 注意事项

- 写操作直接改文件并保留缩进；改前确保 git 里有干净提交更安心。
- 已实测：本仓库 `npm pkg get name` 返回 devtips；set/delete 往返验证正常。
