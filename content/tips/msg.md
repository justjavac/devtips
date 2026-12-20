---
title: "msg：给局域网/远程会话发通知"
slug: msg
summary: "msg * 消息 向当前终端所有会话弹通知，远程协助提醒用户保存工作。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-09-05
publishedAt: 2026-09-05
tags: [windows, 会话, 效率]
draft: true
---

## 操作

```bat
msg * 请保存工作，5 分钟后重启   :: 向所有会话弹消息
msg 会话ID 消息                  :: 指定会话发送
```

## 注意事项

- 需要管理员权限；适合运维重启前提醒，不适合滥用弹窗。
- 已实测：本机 msg 命令存在（需管理员发送，文档级验证）。
