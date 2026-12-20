---
title: "Windows：动态锁，拿着手机离开电脑自动锁屏"
slug: win-dynamic-lock
summary: "手机与电脑蓝牙配对后开启动态锁，人走远了电脑自己锁屏。"
category: network-security
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-11-15
publishedAt: 2026-11-15
tags: [windows, 安全, 蓝牙]
draft: true
---

## 操作

1. 手机与电脑完成蓝牙配对（设置 → 蓝牙和设备）；
2. 设置 → 账户 → 登录选项 → 动态锁 → 勾选"允许 Windows 在你离开时自动锁定设备"；
3. 以后带着手机离开蓝牙范围约 1~2 分钟，电脑自动锁屏。

图书馆、星巴克起身接水，不用再手动 `Win + L`。

## 注意事项

- 依赖蓝牙连接状态，触发有延迟，不等于即时锁屏。
- 灵敏度取决于设备的蓝牙表现，台式机需要有蓝牙适配器。
- 对安全性要求高的场合，还是手动 `Win + L` 最稳。
