---
title: 'SSH config 别名配置与 ssh -G 干跑验证配置是否生效'
slug: ssh-config
summary: '写好 ~/.ssh/config 主机别名后，用 ssh -G 不连接服务器就能检查最终生效的 SSH 参数。'
category: network-security
tools: []
toolVersion: 'OpenSSH_for_Windows 9.5p2 (ssh -G)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['ssh', 'security']
---

服务器一多，SSH 登录命令就成了 `ssh -i ~/.ssh/keys/prod_key -p 2222 opsuser@203.0.113.45` 这么一长串，还经常记不住端口。写进 `~/.ssh/config` 文件给服务器起个短别名后，敲 `ssh myserver` 就能直接连。但配完怎么知道「这个别名到底读到了哪个端口、哪把私钥」，而不用真连上去试错？用 **`ssh -G`** 干跑（dry-run）模式，只打印最终解析出的配置，**完全不发起任何网络连接**。

## 配置文件格式与位置

SSH 客户端默认读取用户主目录下的配置文件：Windows 是 `C:\Users\<你的用户名>\.ssh\config`（或 `-F` 参数指定任意路径的测试文件）。

配置文件的层级规则非常清晰：

- 每一节以 **`Host <别名或通配模式>`** 开头，节内配置对之后紧跟的下一个 `Host` 之前的所有行生效；
- **`Host *`** 是通配所有主机，适合放在**文件最底部**写公共默认项（如心跳保活间隔、默认认证方式）；
- **关键优先级规则：对于同一个配置项，SSH 采用「第一个匹配到的值生效」（First obtained value wins）**，而不是后面的覆盖前面的！所以**越具体的 `Host` 块越要放在前面**，`Host *` 放在最后垫底——否则 `Host *` 里写的 `Port 22` 会抢先命中，导致下面具体 `Host prod` 里写的 `Port 2222` 被忽略！

## 示例配置

```ini
Host prod-web
    HostName 203.0.113.45
    User deploy
    Port 2222
    IdentityFile ~/.ssh/id_ed25519_prod
    IdentitiesOnly yes

# 公共默认参数放最后
Host *
    ServerAliveInterval 60
    ServerAliveCountMax 3
```

保存后日常连接只需敲：

```bash
ssh prod-web
# 相当于执行 ssh -i ~/.ssh/id_ed25519_prod -p 2222 deploy@203.0.113.45
```

## 用 `ssh -G` 不连服务器验证解析结果

`ssh -G <别名>` 的作用是**只让 ssh 解析完所有 `~/.ssh/config` 配置规则，把解析后的完整配置打印到屏幕后立刻退出**，不连网络、不验身份。用 `-F <文件路径>` 可以指定读取某个特定的配置文件（比如你想在正式改 `~/.ssh/config` 前先测测一份草稿配置）：

```bash
ssh -G -F ./my_config_test prod-web | grep -E "^(hostname|user|port|identityfile|identitiesonly) "
```

## 本机实测输出与 `Host *` 继承验证

我们在临时目录写了一份测试配置，故意让 `Host *` 里的 `ServerAliveInterval 60` 和 `Host devbox` 的具体参数搭配，用 `ssh -G -F` 运行：

```bash
ssh -G -F ssh_config_test devbox
```

在本机（`OpenSSH_for_Windows 9.5p2`）过滤关键字段后的**真实输出**：

```text
user deploy
hostname 192.0.2.10
port 2222
serveraliveinterval 60
identityfile /tmp/tmp.itwWpdpsr8/id_ed25519
```

这几行输出把配置合并效果展示得很清楚：

1. 具体的 `Host devbox` 块成功提供了 `hostname 192.0.2.10`（真实目标 IP，不是别名 `devbox`）、`user deploy` 和自定义非标准端口 `port 2222`；
2. 底部的 `Host *` 里的公共项 `serveraliveinterval 60` 也成功继承到了 `devbox` 的连接参数里（SSH 客户端每 60 秒发一次保活包防止长时间闲置断连）；
3. `identityfile` 解析出了对应的密钥文件路径。

如果这个输出里的端口不是你期望的端口，或者 `identityfile` 指向了别的文件——**问题一定出在配置文件的匹配顺序（是不是 `Host *` 放在了最前面把值抢掉了）或通配块重叠**上，改顺序再跑 `ssh -G` 复查即可，全程不用冒连接错误服务器或触发多次密码失败锁账号的风险。

## 实战高频选项解释

- **`IdentitiesOnly yes`（强烈推荐写进多密钥配置里）**：如果你电脑的 `ssh-agent` 里加载了好几把密钥，不加这个选项时 SSH 会把 agent 里的所有密钥挨个拿去服务器试一遍，试到第 3、4 个时服务器 sshd 可能直接以 `Too many authentication failures` 断开连接拒绝登录！加上 `IdentitiesOnly yes` 明确告诉 SSH「只用这个 `Host` 块里指定的 `IdentityFile`」，专治密钥多导致的登录被拒。
- **配置多个别名指向同一台机器**：可以用 `Host web web-prod prod1` 一行写多个空格分隔的别名，它们共享同一组配置。
- **文件权限注意**：在 Linux/macOS 上 SSH 对 `config` 和私钥文件权限要求严格（建议 `chmod 600 ~/.ssh/config`、`chmod 600 ~/.ssh/id_*`），权限过宽（`666`/`644` 私钥）会被客户端拒绝使用并报 `UNPROTECTED PRIVATE KEY FILE` 错误。Windows NTFS 下 OpenSSH 也检查 ACL，私钥文件右键属性 → 安全 → 高级，移除无关继承权限只保留你当前用户拥有读取权限即可。
