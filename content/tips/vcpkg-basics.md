---
title: "vcpkg：C++ 依赖管理，不用满世界找库"
slug: vcpkg-basics
summary: "vcpkg install 安装 C++ 库，配合 Visual Studio/CMake 自动链接头文件与库。"
category: dev-basics
tools: []
toolVersion: "vcpkg 最新版"
verifiedAt: 2026-09-28
publishedAt: 2026-09-28
tags: [cpp, 开发环境, 效率]
draft: true
---

## 操作

```bat
git clone https://github.com/microsoft/vcpkg.git
vcpkg\bootstrap-vcpkg.bat
vcpkg install fmt:x64-windows
```

在 Visual Studio 安装器勾选"使用 vcpkg 的 C++ CMake 工具"即可自动集成。

## 注意事项

- 编译 C++ 库耗时较长，首次使用预留磁盘空间。
- 文档级验证。
