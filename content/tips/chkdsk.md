---
title: "chkdsk：磁盘错误检查与修复"
slug: chkdsk
summary: "chkdsk C: 只读扫描查错，/f 修复错误，系统盘需重启时执行。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-10-27
publishedAt: 2026-10-27
tags: [windows, 磁盘, 救急]
draft: true
---

## 操作

```bat
chkdsk C:              :: 只读扫描，报告文件系统错误
chkdsk C: /f           :: 修复错误（需管理员）
```

## 注意事项

- 修复正在使用的系统盘会提示"下次重启时运行"，别选 D（卸载卷）。
- `/r` 还会扫描坏扇区，机械盘很慢，非必要不跑。
- 文档级验证：只读扫描与 `/f` 修复均需管理员权限，本机未执行。
