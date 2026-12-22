---
title: 'SSH config 配置本地端口转发 LocalForward：ssh -G 干跑验证参数'
slug: ssh-localforward-config-check
summary: '在 SSH config 写 LocalForward 隧道规则后，用 ssh -G 不连接验证转发解析结果。'
category: network-security
tools: []
toolVersion: 'OpenSSH_for_Windows 9.5p2 (ssh -G)'
verifiedAt: 2026-12-22
publishedAt: 2026-12-22
tags: ['ssh', 'network']
---
后端开发几乎都会遇到这个场景：公司内网有一台 MySQL（3306）或 Redis（6379），安全组**不对外开放端口**，只允许通过一台跳板机（堡垒机 / 内网 Linux 主机）SSH 登录后内网访问。你想用本机的 Navicat、DBeaver 或代码连这个数据库，标准方案就是 **SSH 本地端口转发（Local Port Forwarding，`-L` 参数或配置 `LocalForward`）**。

把转发规则写进 SSH `config` 配置文件后，不用每次手敲一长串 `-L` 参数；写完配置后先用 **`ssh -G`** 干跑验证一下规则有没有被 SSH 正确解析，可以避免连上去才发现端口号写错或选项拼错的尴尬。

## 配置文件写法

在 `~/.ssh/config`（或单独的配置文件里）写这样一个主机块：

```ini
Host db-tunnel
    HostName 203.0.113.50
    User tunneluser
    Port 22
    LocalForward 13306 127.0.0.1:3306
    LocalForward 16379 127.0.0.1:6379
    ExitOnForwardFailure yes
```

每一行的含义先读明白（这里有个新手最容易理解反的关键点）：

- `LocalForward 本地监听端口 目标地址:目标端口`：**本地监听端口**（如 `13306`）开在你自己的电脑上；后面的**目标地址 `127.0.0.1` 指的是「远端跳板服务器眼里的 127.0.0.1」——也就是远端服务器自己这台机器**，不是你本机！因为隧道是连到远端 `203.0.113.50` 后，由那台远端服务器去连接 `127.0.0.1:3306`（如果数据库在远端内网的另一台机器上，这里就写远端内网能连通的 IP，例如 `10.0.5.20:3306`）。

## 用 `ssh -G` 干跑实测验证解析结果

`ssh -G` 只解析配置文件并把最终生效参数打印出来，**完全不建立网络连接**，用它核对 `LocalForward` 语法再合适不过。我们在测试配置文件中写入上面的 2 条转发规则并执行：

```powershell
ssh -G -F ssh_config_fwd db-tunnel   # 只解析打印配置不连接
```

```text
user tunneluser
hostname 203.0.113.50
port 22
exitonforwardfailure yes
localforward 13306 [127.0.0.1]:3306
localforward 16379 [127.0.0.1]:6379
```

![SSH config 配置本地端口转发 LocalForward：ssh -G 干跑验证参数 终端实测输出截图](/images/ssh-localforward-config-check-output.png)

## 实测输出里的细节解读

看上面打印出的配置项：

- 主机连接信息正确展开：`user tunneluser`、`hostname 203.0.113.50`、`port 22`；
- 两条本地转发规则完整保留并规范化了格式：

  ```text
  localforward 13306 [127.0.0.1]:3306
  localforward 16379 [127.0.0.1]:6379
  ```

  注意原本写的 `127.0.0.1:3306` 在 `ssh -G` 输出里变成了 `[127.0.0.1]:3306`——SSH 内部把「目标主机」和「端口」规范化成了带方括号的 `[host]:port` 结构（这样将来目标主机是 IPv6 地址带多个冒号时也能无歧义拆分端口），**方括号加上去表示解析正常，不是写错了**；
- **`exitonforwardfailure yes`** 也成功生效：这个选项的作用很实用——如果建立隧道时发现**你本地电脑的 13306 端口已经被别的程序占用了**（比如本地已经装了一个 MySQL 在跑），普通情况下 SSH 可能连上服务器但端口转发静默失败，你浑然不觉以为连的是远端库结果连的是本地库；加上 `ExitOnForwardFailure yes` 后，一旦转发端口绑定失败，SSH 会直接报错退出提醒你，不会带着「假连接」继续跑。

## 配置确认无误后怎么真正启动隧道连接

本文以上通过 `ssh -G` 实测验证了配置文件的解析结果（无需真实跳板机就能做）。当你手里有真实可登录的跳板服务器地址时，启动隧道的方法如下：

```bash
# 方式 1：不打开远程 shell，只在后台静默挂起 SSH 隧道连接（-N 表示不执行远程命令，-f 表示后台运行）
ssh -N -f db-tunnel

# 方式 2：前台保持挂着（不开远程 shell 但占住当前终端窗口，关窗口隧道就断开，方便看断线重连日志）
ssh -N db-tunnel
```

隧道连上并保持运行期间，你本机的数据库客户端只要连 **`127.0.0.1:13306`**（MySQL）或 **`127.0.0.1:16379`**（Redis），流量就会顺着加密 SSH 隧道穿过跳板机，到达它配置的远端 `127.0.0.1:3306` / `6379`——对本地客户端来说，就像数据库直接装在你自己电脑上一样。完事之后结束隧道：如果在前台运行直接 `Ctrl + C`；如果用了 `-f` 后台运行，用 `ps` / `Get-Process ssh` 找到对应的 ssh 进程结束掉即可。

## 补充：SSH 三种转发方向一句话区分

- **`-L`（LocalForward，本地转发）**：把**本地端口**映射到远端目标（最常用，场景是「我本地工具连远端内网数据库/内网服务」）。
- **`-R`（RemoteForward，远程转发）**：把**远端服务器端口**映射到本地目标（场景是「我在内网本机跑了个 demo 服务，让外网服务器通过它的某个端口临时能访问到我的本机服务」，或内网穿透场景）。
- **`-D`（DynamicForward，动态 SOCKS 代理转发）**：在本地开一个 SOCKS5 代理端口（如 `-D 1080`），所有走这个代理的流量都通过 SSH 隧道从远端服务器出口出去（适合整片内网网段浏览或工具走代理的场景）。
