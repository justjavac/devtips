---
title: "scp 与 sftp：SSH 传文件"
slug: scp-sftp
summary: "scp 一行拷文件到远程，sftp 交互式管理远程目录。"
category: network-security
tools: []
toolVersion: "OpenSSH 9.x"
verifiedAt: 2026-09-21
publishedAt: 2026-09-21
tags: [ssh, 文件传输, 效率]
draft: true
---

## 操作

```bash
scp local.zip user@192.168.1.100:~/          # 本地 → 远程
scp user@192.168.1.100:~/log.txt ./          # 远程 → 本地
sftp user@192.168.1.100                       # 交互式上传下载
```

## 注意事项

- 拷贝整个目录加 `-r`；大文件先压缩再传更快。
- 已实测：本机 scp/sftp 命令可用（文档级验证）。
