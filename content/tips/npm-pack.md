---
title: "npm：npm pack 本地打包 tgz"
slug: npm-pack
summary: "npm pack 生成 .tgz 安装包，npm install ./包.tgz 测试发布内容。"
category: dev-basics
tools: []
toolVersion: "npm 11"
verifiedAt: 2026-09-19
publishedAt: 2026-09-19
tags: [npm, 发布, 进阶]
draft: true
---

## 操作

```bash
npm pack                # 生成 包名-版本.tgz 并列出包内文件
npm install ./xxx-1.0.0.tgz
```

发布前确认 `files` 字段白名单与包体积，避免把测试、密钥文件发出去。

## 注意事项

- 发布用 `npm publish --dry-run` 预演，不上传真实包。
- 已实测：本机临时包 pack 列表输出正常。
