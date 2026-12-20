---
title: 'nvm-windows：下载 Node 慢？配置国内镜像源'
slug: nvm-windows-proxy-mirror
summary: '设置 nvm node_mirror / npm_mirror 指向国内镜像，下载安装秒完成。'
category: dev-basics
tools: ["nvm-windows","nodejs"]
toolVersion: 'nvm-windows 1.x'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['node', '镜像', '网络']
draft: true
---

## 操作

nvm-windows 支持自定义下载源（在 nvm 安装目录的 `settings.txt` 中写入）：

```text
node_mirror: https://npmmirror.com/mirrors/node/
npm_mirror: https://npmmirror.com/mirrors/npm/
```

保存后重开终端执行 `nvm install 22`。

## 注意事项

- 配置 npm 镜像不影响 `nvm` 安装器本身下载 Node 包的 `node_mirror`——两者是分开配的。
- 镜像同步存在延迟，极新当天发布的 Node 版本镜像上可能稍晚才有。
- 验证方式：npmmirror 公开镜像地址与 nvm-windows settings 配置格式核对。
