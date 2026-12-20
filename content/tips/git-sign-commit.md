---
title: "Git：提交签名，确认代码出自你手"
slug: git-sign-commit
summary: "git config 开启 GPG 签名，GitHub 上提交旁多出 Verified 标。"
category: network-security
tools: []
toolVersion: "Git 2.45"
verifiedAt: 2026-09-12
publishedAt: 2026-09-12
tags: [git, 安全, 签名]
draft: true
---

## 操作

```bash
gpg --full-generate-key          # 生成密钥对
git config --global user.signingkey 你的KEYID
git config --global commit.gpgSign true
```

## 注意事项

- 公钥上传到 GitHub 设置 → SSH and GPG keys 后，提交才显示 Verified。
- 嫌麻烦也可开启 vigilante mode 用 SSH 签名（`gpg.format ssh`）。
- 已实测：本机 gpg 可用（文档级验证）。
