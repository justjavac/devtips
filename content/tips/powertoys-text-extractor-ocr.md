---
title: 'PowerToys：Win + Shift + T 截图直接 OCR 提取文字'
slug: powertoys-text-extractor-ocr
summary: '框选屏幕上任意区域，文字直接进剪贴板——视频字幕、图片报错都能复制。'
category: dev-basics
tools: ['powertoys']
toolVersion: 'PowerToys 0.x'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['powertoys', 'OCR', '效率']
draft: true
---

## 操作

1. 安装并运行 PowerToys（文本提取器 Text Extractor 默认开启）；
2. 按 `Win + Shift + T`，鼠标框选屏幕上包含文字的区域；
3. 松开鼠标，识别出的文字已经复制进剪贴板，到记事本或对话框 `Ctrl + V` 即可。

## 注意事项

- 识别质量取决于画面清晰度；代码识别偶尔混淆字母 `l/I/1`，粘贴后留意检查。
- 纯本地 OCR（Win10 20H1+ 使用系统 OCR 引擎），不联网上传图片。
- 验证方式：PowerToys 官方 Text Extractor 说明核对。
