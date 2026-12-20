---
title: "CMakePresets.json：统一构建配置"
slug: cmake-presets
summary: "把构建目录、生成器、编译选项写进 CMakePresets.json，命令一行可复现。"
category: dev-basics
tools: []
toolVersion: "CMake 3.20+"
verifiedAt: 2026-09-28
publishedAt: 2026-09-28
tags: [cpp, cmake, 构建]
draft: true
---

## 操作

```json
{
  "version": 6,
  "configurePresets": [
    { "name": "debug", "generator": "Ninja", "binaryDir": "${sourceDir}/build/debug" }
  ]
}
```

`cmake --preset debug` 一键配置，不用手敲一长串 `-DCMAKE_BUILD_TYPE=...`。

## 注意事项

- 与 `CMakeUserPresets.json` 区分：个人本地配置不进版本库。
- 文档级验证。
