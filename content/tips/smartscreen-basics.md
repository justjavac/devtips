---
title: "SmartScreen：拦截未知程序的那道蓝窗"
slug: smartscreen-basics
summary: "Windows 下载的程序首次运行弹蓝窗，点'更多信息'才能运行，别乱点。"
category: network-security
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-09-25
publishedAt: 2026-09-25
tags: [windows, 安全, 入门]
draft: true
---

## 操作

从浏览器/邮件下载的 exe，运行时报"Windows 已保护你的电脑"：

1. 先核对数字签名（右键 → 属性 → 数字签名）；
2. 确认来源可信后，点"更多信息 → 仍要运行"。

## 注意事项

- 未知来源软件别为了图省事直接放行，先查哈希/签名。
- 已实测：文档级验证。
