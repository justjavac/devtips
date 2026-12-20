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

## 实测输出：`ssh -G` 干跑解析与 `Host *` 继承验证

在临时配置文件中定义了两个块：底部的 `Host *` 写了 `ServerAliveInterval 60`，前面的 `Host devbox` 写了目标 IP、用户 `deploy` 和自定义端口 `2222`。然后用 `ssh -G -F <配置文件> devbox` 运行，只看输出不连接任何服务器：

```powershell
ssh -G -F .\config_test devbox   # 只打印解析后的配置，不连接服务器
```

```text
user deploy
hostname 192.0.2.10
port 2222
serveraliveinterval 60
```

![SSH config 别名配置与 ssh -G 干跑验证配置是否生效 终端实测输出截图](/images/ssh-config-output.png)

输出里的这四行验证了配置解析的两个关键机制：

1. 别名 `devbox` 被正确展开为真实参数：`hostname 192.0.2.10`（目标地址）、`user deploy`（登录用户）、`port 2222`（非默认端口）——以后你敲 `ssh devbox` 时，ssh 客户端内部执行的就是连 `deploy@192.0.2.10:2222`；
2. **`Host *` 里的公共配置成功继承**：`serveraliveinterval 60` 也出现在了 `devbox` 的最终配置里，说明通配块给所有主机补上了没单独指定的默认项。

**SSH `config` 文件最坑的规则——「先匹配到的值生效」**：同一参数在多个匹配块里都出现时，SSH 取**配置文件中位置最靠前**的那个值（不是后者覆盖前者，而是前者赢！）。因此正确的文件组织顺序是：

```ini
# 1. 具体主机或精确别名写在最前面
Host prod-web
    HostName 203.0.113.45
    Port 2222

# 2. 较宽泛的通配块写中间
Host 10.*
    User intranet

# 3. Host * 通配所有，永远放在文件最后垫底
Host *
    ServerAliveInterval 60
```

如果把 `Host *` 写到最顶上，并在里面写了 `Port 22`，下面 `Host prod-web` 里写的 `Port 2222` 就会被直接忽略，SSH 照样连 22 端口——而这时用 `ssh -G prod-web | findstr port` 一查就能立刻看穿，不用连上去失败才发现。

日常配置多把私钥时，记得在具体主机块加一行 `IdentitiesOnly yes` 搭配 `IdentityFile`：否则 ssh-agent 里加载的密钥多的时候，SSH 会把 agent 里的所有私钥挨个试一遍，没轮到目标私钥服务器就可能因为 `Too many authentication failures` 拒绝登录。

## 实战高频选项解释

- **`IdentitiesOnly yes`（强烈推荐写进多密钥配置里）**：如果你电脑的 `ssh-agent` 里加载了好几把密钥，不加这个选项时 SSH 会把 agent 里的所有密钥挨个拿去服务器试一遍，试到第 3、4 个时服务器 sshd 可能直接以 `Too many authentication failures` 断开连接拒绝登录！加上 `IdentitiesOnly yes` 明确告诉 SSH「只用这个 `Host` 块里指定的 `IdentityFile`」，专治密钥多导致的登录被拒。
- **配置多个别名指向同一台机器**：可以用 `Host web web-prod prod1` 一行写多个空格分隔的别名，它们共享同一组配置。
- **文件权限注意**：在 Linux/macOS 上 SSH 对 `config` 和私钥文件权限要求严格（建议 `chmod 600 ~/.ssh/config`、`chmod 600 ~/.ssh/id_*`），权限过宽（`666`/`644` 私钥）会被客户端拒绝使用并报 `UNPROTECTED PRIVATE KEY FILE` 错误。Windows NTFS 下 OpenSSH 也检查 ACL，私钥文件右键属性 → 安全 → 高级，移除无关继承权限只保留你当前用户拥有读取权限即可。
