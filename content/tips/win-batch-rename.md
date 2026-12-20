---
title: "Windows：全选后 F2，批量重命名自动加序号"
slug: win-batch-rename
summary: "全选文件按 F2 输入新名，整批自动变成'名称 (1)(2)(3)…'。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-11-15
publishedAt: 2026-11-15
tags: [windows, 文件管理, 批量]
draft: true
---

## 操作

1. 在文件夹里 `Ctrl + A` 全选（或按住 Ctrl / Shift 挑一批）；
2. 按 `F2`（或右键 → 重命名），输入新名称，回车；
3. 整批文件立即变为 `新名 (1).ext`、`新名 (2).ext`……扩展名原样保留，顺序按当前排序。

整理截图、导出素材、会议照片时，一秒从"IMG_4392"恢复社会秩序。改完反悔？`Ctrl + Z` 整批一起撤销。

## 注意事项

- 序号顺序 = 资源管理器**当前排序**——先按名称/日期/大小把文件排好，再执行批量改名。
- 编号格式固定为 `名称 (序号)`；想要 `001_合同` 这种自定义格式，用 PowerToys 里的 **PowerRename**（支持正则、实时预览、序号位数）。
- 在 OneDrive 同步目录里批量改名会触发整批同步，量大时等它传完再继续操作。
