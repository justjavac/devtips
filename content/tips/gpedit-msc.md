---
title: "gpedit.msc：组策略编辑器，系统微调中枢"
slug: gpedit-msc
summary: "gpedit.msc 打开本地组策略，更新延迟、锁屏、权限都能集中配置。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11 专业版"
verifiedAt: 2026-09-02
publishedAt: 2026-09-02
tags: [windows, 组策略, 效率]
draft: true
---

## 操作

```bat
Win + R → gpedit.msc
```

常用项：计算机配置 → 管理模板 → Windows 组件 → Windows 更新（推迟更新）、系统 → 登录（隐藏账户头像）。

## 注意事项

- **家庭版没有 gpedit.msc**，可用注册表实现同等效果（改前备份）。
- 已实测：本机为 Windows 11 家庭版，文档级验证。
