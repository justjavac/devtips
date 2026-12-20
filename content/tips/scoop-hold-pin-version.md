---
title: 'Scoop：锁定某个版本不被 update 升级'
slug: scoop-hold-pin-version
summary: '项目依赖特定 Node/Python 版本时，用 scoop hold 锁定它防止误升。'
category: dev-basics
tools: ['scoop']
toolVersion: 'Scoop 最新版'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['scoop', '版本锁定', '包管理']
draft: true
---

## 操作

```powershell
scoop hold python           # 锁定 Python 不随 scoop update * 升级
scoop list                  # 列表中 locked 列显示 Hold 即已锁定
scoop unhold python         # 解除锁定
```

## 注意事项

- 锁定只是跳过批量升级，不要长期锁着不管安全更新——项目升完版记得 `unhold`。
- 验证方式：Scoop 官方命令说明核对。
