---
title: "fc：系统自带的文件对比，/b 比二进制"
slug: fc-compare
summary: "fc 文本逐行对比、fc /b 二进制逐字节对比，两个文件一不一样立刻知道。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-11-24
publishedAt: 2026-11-24
tags: [windows, 文件对比, 效率]
draft: true
---

## 操作

```bat
fc file1.txt file2.txt          :: 文本逐行对比，列出差异行
fc /b file1.bin file2.bin       :: 二进制逐字节对比
fc /n file1.txt file2.txt       :: 显示行号
```

## 注意事项

- 文本模式对编码敏感，UTF-8 中文文件可能误报差异，必要时先统一编码。
- 二进制模式只报告"是否一致 + 差异偏移"，不展示具体内容。
- 已实测：本机文本差异与二进制一致性判断均正确。
