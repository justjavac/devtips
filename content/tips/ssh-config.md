---
title: "SSH config：给服务器起短别名"
slug: ssh-config
summary: "~/.ssh/config 写别名，ssh prod 代替 ssh 长参数连接。"
category: network-security
tools: []
toolVersion: "OpenSSH 9.x"
verifiedAt: 2026-09-21
publishedAt: 2026-09-21
tags: [ssh, 配置, 效率]
---

## 操作

```ini
Host prod
  HostName 192.168.1.100
  User ubuntu
  Port 2222
  IdentityFile ~/.ssh/id_ed25519
```

之后直接 `ssh prod`、`scp file.txt prod:~/` 都能用。

## 注意事项

- 配置文件权限别给其他人写，Windows 上存 `%USERPROFILE%\.ssh\config`。
- 已实测：本机 `ssh -G` 配置解析正常。
