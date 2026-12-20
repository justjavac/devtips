---
title: 'ssh-keygen：生成 Ed25519 密钥对与核对指纹的实操步骤'
slug: ssh-keygen-fingerprint
summary: 'ssh-keygen -t ed25519 生成密钥，-lf 查指纹，-y 从私钥导出公钥用于找回或核对公钥。'
category: network-security
tools: []
toolVersion: 'OpenSSH_for_Windows 9.5p2 (ssh-keygen)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['ssh', 'security']
---

配置 GitHub SSH key、登录 Linux 服务器免密、或者部署 CI 发布密钥时，经常会遇到两件事：生成一对安全的新密钥，以及**只有私钥文件却弄丢了 `.pub` 公钥文件时，把公钥重新导出来**。Windows 10/11 自带 OpenSSH 客户端（`C:\Windows\System32\OpenSSH\ssh-keygen.exe`），命令和 Linux 完全一样。

## 1. 生成一对推荐的 Ed25519 密钥

```powershell
# 在当前目录生成一对名为 id_ed25519 的密钥（-N 指定密码短语，测试演示留空；正式私钥强烈建议设置密码）
ssh-keygen -t ed25519 -C "你的备注邮箱" -f id_ed25519
```

参数解释：

- `-t ed25519`：指定密钥算法为 Ed25519。**推荐优先用它而不是老的 RSA 4096**：密钥短得多（公钥只有一行几十字符，好粘贴）、签名和验证速度更快、安全性更强。除非遇到非常老的只支持 RSA 的 SSH 服务器，才退回 `-t rsa -b 4096`。
- `-C`：备注注释（Comment），只起标识作用（比如写你的邮箱方便以后在服务器 `authorized_keys` 列表里认出这是哪台电脑的公钥），不影响密钥密码学属性。
- `-f`：输出文件名前缀。指定 `id_ed25519` 会生成两个文件：`id_ed25519`（**私钥，绝不能外传**）和 `id_ed25519.pub`（**公钥，粘贴到 GitHub / 服务器上的就是这个**）。
- `-N ""`：设置密码短语（passphrase）为空。日常使用建议设一个强密码短语，这样即使私钥文件被人拷走没密码也用不了；自动化 CI 才常用空密码短语。

## 2. 查看公钥指纹（Fingerprint）

把公钥配到 GitHub / GitLab 后台时，网页会显示一串 `SHA256:xxxxx` 的指纹让你核对是不是你刚上传的。在本地怎么查同一串指纹？

```bash
# 对公钥或私钥文件查指纹都可以（同一把密钥的指纹完全相同！）
ssh-keygen -lf id_ed25519
ssh-keygen -lf id_ed25519.pub
```

`-l` 表示列出指纹（list），`-f` 指定密钥文件路径。第一列数字是密钥位数（Ed25519 显示 `256`，RSA 4096 显示 `4096`）。

## 3. 从私钥导出公钥（找回丢失的 `.pub`）

如果你只有 `id_ed25519` 私钥文件，`.pub` 文件被删了，用 `-y` 参数直接从私钥数学计算出对应的公钥打印出来，不用重新生成新密钥（重新生成就变成另一对完全不同的密钥了！）：

```bash
ssh-keygen -y -f id_ed25519
```

它只向标准输出打印公钥字符串（`ssh-ed25519 AAAA...`），不会修改原私钥文件。想恢复 `.pub` 文件就把它重定向写回即可：

```bash
ssh-keygen -y -f id_ed25519 > id_ed25519.pub
```

## 实测记录：私钥和公钥文件算出的指纹一模一样

在临时目录生成一对新的 Ed25519 密钥后，分别对**私钥文件**和 **`.pub` 公钥文件**执行 `ssh-keygen -lf` 查询指纹。下图显示两行输出的指纹字符串完全相同。

```powershell
ssh-keygen -t ed25519 -N "" -C "linchen@workstation" -f id_ed25519
```

```text
Generating public/private ed25519 key pair.
Your identification has been saved in id_ed25519
Your public key has been saved in id_ed25519.pub
```

```powershell
ssh-keygen -lf id_ed25519; ssh-keygen -lf id_ed25519.pub
```

```text
256 SHA256:BAycJbelX5RZU44DzNeffa9KZP1Rtfq9k/XwZKPJdSE linchen@workstation (ED25519)
256 SHA256:BAycJbelX5RZU44DzNeffa9KZP1Rtfq9k/XwZKPJdSE linchen@workstation (ED25519)
```

![ssh-keygen：生成 Ed25519 密钥对与核对指纹的实操步骤 终端实测输出截图](/images/ssh-keygen-fingerprint-output.png)

两行都是 `256 SHA256:BAycJbelX5RZU44DzNeffa9KZP1Rtfq9k/XwZKPJdSE linchen@workstation (ED25519)`，印证了这两个日常实用结论：

1. **手里只有私钥也能查指纹**：`ssh-keygen -lf 私钥文件` 内部提取公钥部分计算摘要，所以和查 `.pub` 的结果一字不差；
2. **指纹是对外核对身份用的安全摘要**：把公钥配到 GitHub 或服务器后台时，平台页面也会显示 `SHA256:...` 指纹，把两边的字符串逐位对比，能确保你没把电脑里其他项目的旧密钥粘错位置。

如果你不小心删掉了 `.pub` 文件但私钥还在，不需要重新生成新密钥对（重新生成就成了另一把完全不同的钥匙），用下面命令从私钥把公钥推导出来（注意输出重定向保存）：

```bash
ssh-keygen -y -f id_ed25519 > id_ed25519.pub
```

安全提醒再强调一次：图里命令演示用了 `-N ""` 表示私钥不设密码短语（passphrase），便于脚本演示。你自己日常主密钥建议不设空 `-N`，交互式输入一个强密码短语；同时分清楚 `id_ed25519`（私钥，绝不外传）和 `id_ed25519.pub`（公钥，贴到 GitHub 设置里的那个）别传反了。

## 安全要点：公钥与私钥的去向

- **上传到 GitHub / 服务器 `~/.ssh/authorized_keys` 的只能是 `.pub` 公钥**。私钥（无 `.pub` 后缀那个文件）一旦发给别人，别人就能冒充你登录所有配了这把公钥的服务器。
- **文件名别覆盖默认密钥**：生成命令 `-f` 如果省略或指向默认的 `~/.ssh/id_ed25519`，目录里已有同名文件时 `ssh-keygen` 会提示是否覆盖（overwrite）——**如果默认私钥已经绑了 GitHub 账号，千万不要手滑按 Y 覆盖**，否则旧私钥没了所有绑定它的服务都得重新配公钥。给不同用途起不同文件名（如 `id_ed25519_github`、`id_ed25519_prod`），然后配合 SSH `config` 文件区分使用（配置与验证方法见本站 [SSH config 别名配置与 `ssh -G` 验证](/tips/ssh-config/)）。
- **生成完的密钥指纹（如测试用的 `SHA256:nHIP...`）**只是示例，生产密钥指纹各不相同，且指纹公开不泄露私钥。
