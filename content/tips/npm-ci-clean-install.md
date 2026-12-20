---
title: "npm：npm ci 干净安装，CI 和复现环境首选"
slug: npm-ci-clean-install
summary: "npm ci 严格按 lock 文件全新安装，不更新版本、速度更快，适合 CI。"
category: dev-basics
tools: []
toolVersion: "npm 11"
verifiedAt: 2026-11-21
publishedAt: 2026-11-21
tags: [npm, 依赖管理, ci]
draft: true
---

## 操作

```bash
npm ci
```

与 `npm install` 的核心区别：

| | `npm install` | `npm ci` |
| --- | --- | --- |
| 版本来源 | 按 semver 范围**尽量更新** | 严格照 package-lock.json |
| lock 文件 | 可能被改写 | 只读不动 |
| node_modules | 增量安装 | 先清空再装 |

结果可复现，这正是 CI 和"我这能跑你那不能跑"排障时需要的。

## 注意事项

- 没有 `package-lock.json` 时 `npm ci` 直接报错——先 `npm install` 生成 lock。
- 本地日常开发用 install，提交前验证和 CI 用 ci。
- 已实测：临时项目生成 lock 后 `npm ci` 精确安装成功。
