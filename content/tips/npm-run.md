---
title: "npm：npm run 的细节，-- 传参、--if-present"
slug: npm-run
summary: "npm run 透传参数加 --，--if-present 无脚本不报错，CI 更稳。"
category: dev-basics
tools: []
toolVersion: "npm 11"
verifiedAt: 2026-10-23
publishedAt: 2026-10-23
tags: [npm, 进阶, 效率]
draft: true
---

## 操作

```bash
npm run test -- --grep "login"    # -- 后面的参数传给底层命令
npm run lint --if-present         # 没配 lint 也不报错
npm run                           # 列出所有可用脚本
```

## 注意事项

- 不加 `--` 时有些参数会被 npm 自己吃掉。
- 已实测：本机 `npm run --if-present` 行为正常。
