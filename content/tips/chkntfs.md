---
title: "chkntfs：查磁盘脏位，取消自动检查"
slug: chkntfs
summary: "chkntfs C: 看磁盘脏标记，每次开机都跑检查可取消。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-09-01
publishedAt: 2026-09-01
tags: [windows, 磁盘, 排障]
---

## 操作

```bat
chkntfs C:           :: 查询磁盘是否被标记为脏
```

如果非正常断电后每次开机都自动检查磁盘，多为脏位未清或存在坏道，先备份数据再跑 `chkdsk`。

## 注意事项

- 查询无需管理员，修改 `chkntfs /x C:` 需管理员。
- 已实测：本机 `chkntfs C:` 正常返回脏位状态。
