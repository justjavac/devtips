---
title: "npm：语义化版本 ^ 与 ~，看懂 package.json"
slug: npm-semver
summary: "^1.2.3 允许次版本升级，~1.2.3 只补补丁，lock 文件锁定实际安装版本。"
category: dev-basics
tools: []
toolVersion: "npm 11"
verifiedAt: 2026-10-22
publishedAt: 2026-10-22
tags: [npm, 入门, 依赖管理]
draft: true
---

## 操作

- `1.2.3`：精确版本；
- `^1.2.3`：兼容最新次版本（`>=1.2.3 <2.0.0`）；
- `~1.2.3`：兼容补丁（`>=1.2.3 <1.3.0`）；
- `*` / `latest`：最新版（库项目别用）。

## 注意事项

- 主版本 0.x 时 `^0.2.3` 只兼容到 `0.3.0`（语义化版本对 0.x 的特殊规则）。
- 实际装哪个版本看 `package-lock.json`。
- 已实测：本仓库 semver 范围与 lock 对应正常。
