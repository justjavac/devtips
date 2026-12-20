---
title: "logoff：注销当前用户会话"
slug: logoff
summary: "logoff 直接注销当前会话，无需点开始菜单，可带会话 ID 注销指定会话。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-09-05
publishedAt: 2026-09-05
tags: [windows, 会话, 命令行]
draft: true
---

## 操作

```bat
```bat
logoff           :: 注销当前登录会话
logoff /?        :: 查看用法（可带会话 ID 注销指定会话）
```

## 注意事项

- 注销会关闭当前用户所有未保存的程序，执行前保存好文件。
- 已实测：本机 `logoff /?` 帮助输出正常（文档级验证）。
