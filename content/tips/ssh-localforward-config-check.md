---
title: 'SSH config 配置本地端口转发 LocalForward：ssh -G 干跑验证参数'
slug: ssh-localforward-config-check
summary: '在 SSH config 写 LocalForward 隧道规则后，用 ssh -G 不连接验证转发解析结果。'
category: network-security
tools: []
toolVersion: 'OpenSSH_for_Windows 9.5p2 (ssh -G)'
verifiedAt: 2026-12-22
publishedAt: 2026-12-22
updatedAt: 2026-12-23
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

## 常见报错与排查对照

`ssh -G` 验证端口转发配置非常快，但要注意「配置语法干跑通过」和「真正连上去端口绑定成功」是两道不同的关卡：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 配置文件里两条 `LocalForward` 写了**同一个本地监听端口**（如两个都写 `15432`），`ssh -G` 检查居然通过不报错，真正 `ssh` 连上后却有一个隧道没起来 | 本机实测：`LocalForward 15432 ...` 写两次不同目标，`ssh -G` 返回退出码 `0` 并把两条都原样列在 `localforward` 列表里（`parsed_localforward_count=2`）！因为 `-G` 只校验配置语法格式，**不会真的去 bind 本地端口**；只有真正建立连接时操作系统 bind 第二个相同端口才会因地址占用失败 | 配置层面保证本地监听端口互不重复；同时在转发配置里加上 `ExitOnForwardFailure yes`——这样一旦某个转发端口本地绑定失败或远端监听失败，ssh 会直接报错退出而不是只留个 shell 让你误以为隧道已通（本机实测 `ssh -G` 中该参数解析为 `exitonforwardfailure=['yes']`） |
| 同时写了配置文件 `LocalForward` 和命令行 `ssh -L ...` 参数，以为命令行 `-L` 会「覆盖/替换」掉配置文件里的 `LocalForward` 列表 | 端口转发列表与普通单值参数（如 `User`/`Port` 先到先得）的合并规则**不同**：多值转发参数是**累加（append/prepend）**而不是替换！本机实测配置文件已有 3 条 `LocalForward` 时再传 `-L 28080:...`，`ssh -G` 输出的 `localforward` 变成 **`4` 条**（配置文件原 3 条全部还在，且命令行新加的 `28080` 被排在列表**最前面**！） | 临时调隧道时如果你只想开某一条转发而不想要配置文件里的其他几条，不要往原别名上叠 `-L`，而是临时用另一个精简别名的配置文件 `ssh -F 精简配置 -N`，或先注释掉不用的 `LocalForward` 再启动——避免多个转发悄悄全起来 |
| 看 `ssh -G` 的 `localforward` 行发现有的地址带方括号 `[127.0.0.1]:15432`，有的只有裸端口 `18080`，以为配置写坏了 | `ssh -G` 对转发行做的是规范化打印：如果配置里监听端写了绑定地址（如 `127.0.0.1:15432` 或 `localhost:16379`），输出会格式化为 `[地址]:监听端口 [目标]:目标端口`（把主机部分放进方括号与端口分开，兼容 IPv6 冒号写法）；如果配置只写了裸端口 `18080` 没指定监听绑定地址，`-G` 保留为 `18080 [目标]:端口`（裸端口表示默认绑定监听地址） | 解析 `ssh -G` 的转发列表时不要写死只匹配 `[...]` 前缀格式，要同时兼容「裸端口号开头」与「`[主机]:端口` 开头」两种规范形式；检查是否只绑在本地回环可核对监听地址部分是不是 `127.0.0.1` 或 `localhost`（默认裸端口在 `GatewayPorts` 为 no 时默认仅绑本机回环） |
| 误把端口号写错（如 `LocalForward 99999 ...` 或漏写了目标端口只写一半）启动 ssh 报 `Bad local forwarding specification` | 本机 `ssh -G` 实测对 `LocalForward 99999 127.0.0.1:3306` 在干跑阶段就返回了 **退出码 255** 和 `Bad forwarding specification.`（连端口号超出 1~65535 这种基本范围都在解析配置时拦下了） | 改完任何转发配置后先跑 `ssh -G -F 配置文件 别名` 并用文本筛选查看 `forward` 相关行（Windows 用 findstr 或 PowerShell Select-String），检查返回码为 0 且列出的 `localforward` 行数与预期一致——返回码 255 就是端口/格式语法写错了 |
| 隧道连上了、本地端口也在监听了，但 `curl http://127.0.0.1:本地端口` 报 `Empty reply`（52）或连接被立刻重置/拒绝 | `LocalForward 本地端口 远端目标IP:远端端口` 中第二个地址 `远端目标IP` 是**从 SSH 服务器（远端机器）的视角**去连接的地址，不是你本机的视角！很多人把远端内网 IP 和本机 `127.0.0.1` 搞反：比如远端数据库装在跳板机本机应写 `127.0.0.1:3306`（从跳板机看自己），如果写 `0.0.0.0` 或本机地址就会连错地方 | 先用「SSH 登录到跳板机后在跳板机上 `curl`/`Test-NetConnection` 那个 `远端目标IP:远端端口`」验证从跳板机到真实服务的这一跳通不通；另外目标服务监听在远端 `127.0.0.1` 时普通本地转发就能连，不需要远端开公网端口 |

## 进阶实战：三种转发类型混排、`-L` 叠加顺序、重复监听端口与非法端口干跑边界

脚本配置了一个包含 3 种本地转发写法（显式 IPv4 绑定地址、`localhost` 绑定地址、裸监听端口）外加 1 条 `RemoteForward` 和 1 条 `DynamicForward` 的别名，并设置 `ExitOnForwardFailure yes`。用 `ssh -G` 打印全部解析结果，随后测试命令行追加 `-L` 后的总数和排列位置、配置内重复监听端口能否通过 `-G`、以及非法端口 `99999` 在 `-G` 阶段的退出码。

```python
import subprocess
import sys
import tempfile
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")


def ssh_g(cfg_path, target, extra=None):
    cmd = ["ssh", "-G", "-F", str(cfg_path)]
    if extra:
        cmd.extend(extra)
    cmd.append(target)
    r = subprocess.run(cmd, capture_output=True, timeout=15)
    lines = [l.strip() for l in r.stdout.decode("utf-8", errors="replace").splitlines() if l.strip()]
    groups = {}
    for l in lines:
        k, _, v = l.partition(" ")
        groups.setdefault(k.lower(), []).append(v)
    return r.returncode, groups, r.stderr.decode("utf-8", errors="replace")


with tempfile.TemporaryDirectory() as td:
    td = Path(td)
    cfg = td / "forward_config"
    cfg.write_text(
        "Host multi-fwd\n"
        "    HostName 203.0.113.50\n"
        "    User tunneluser\n"
        "    Port 2222\n"
        "    ExitOnForwardFailure yes\n"
        "    LocalForward 127.0.0.1:15432 127.0.0.1:5432\n"
        "    LocalForward localhost:16379 localhost:6379\n"
        "    LocalForward 18080 127.0.0.1:8080\n"
        "    RemoteForward 19090 127.0.0.1:9090\n"
        "    DynamicForward 127.0.0.1:11080\n",
        encoding="utf-8",
    )

    rc, g, err = ssh_g(cfg, "multi-fwd")
    print("ssh_-G exit=", rc)
    print("  exitonforwardfailure=", g.get("exitonforwardfailure"))
    print("  localforward_count=", len(g.get("localforward", [])))
    for v in g.get("localforward", []):
        print("    localforward:", v)
    print("  remoteforward=", g.get("remoteforward"))
    print("  dynamicforward=", g.get("dynamicforward"))

    assert rc == 0
    assert len(g.get("localforward", [])) == 3
    assert len(g.get("remoteforward", [])) == 1 and len(g.get("dynamicforward", [])) == 1
    assert g.get("exitonforwardfailure") == ["yes"]

    # 命令行 -L 与配置文件 LocalForward 叠加行为实测（是叠加还是覆盖）
    rc2, g2, _ = ssh_g(cfg, "multi-fwd", ["-L", "28080:127.0.0.1:8081"])
    print(f"cli_-L_combined_with_config_localforward_count={len(g2.get('localforward', []))} values={g2.get('localforward')}")
    assert rc2 == 0 and len(g2.get("localforward", [])) == 4

    # 重复本地监听端口的配置在 ssh -G 解析阶段是否报错（实测：语法解析 vs 运行期绑定冲突）
    dup_cfg = td / "dup_forward"
    dup_cfg.write_text(
        "Host dup-fwd\n"
        "    HostName 203.0.113.50\n"
        "    LocalForward 15432 127.0.0.1:1111\n"
        "    LocalForward 15432 127.0.0.1:2222\n",
        encoding="utf-8",
    )
    rc_dup, g_dup, err_dup = ssh_g(dup_cfg, "dup-fwd")
    print(f"duplicate_local_listen_port_in_config ssh_-G exit={rc_dup} parsed_localforward_count={len(g_dup.get('localforward', []))} err=[{err_dup.strip()[:120]}]")

    # 语法本身非法的转发规则（端口号超出 65535）在 ssh -G 阶段被拦截
    bad_cfg = td / "bad_forward"
    bad_cfg.write_text("Host bad-fwd\n    LocalForward 99999 127.0.0.1:3306\n", encoding="utf-8")
    rc_bad, _, err_bad = ssh_g(bad_cfg, "bad-fwd")
    err_first = err_bad.strip().splitlines()[0] if err_bad.strip() else ""
    print(f"invalid_port_99999_localforward ssh_-G exit={rc_bad} err=[{err_first}]")
    assert rc_bad != 0

    print("ALL_ASSERTIONS_PASSED")
```

在 OpenSSH_for_Windows 9.5p2（Python 调用 ssh.exe -G 干跑，不连接任何远端服务器） 下完整执行上面脚本并跑完全部检查项，退出码 0；实际屏幕输出如下所示：

```text
ssh_-G exit= 0
  exitonforwardfailure= ['yes']
  localforward_count= 3
    localforward: [127.0.0.1]:15432 [127.0.0.1]:5432
    localforward: [localhost]:16379 [localhost]:6379
    localforward: 18080 [127.0.0.1]:8080
  remoteforward= ['19090 [127.0.0.1]:9090']
  dynamicforward= ['[127.0.0.1]:11080']
cli_-L_combined_with_config_localforward_count=4 values=['28080 [127.0.0.1]:8081', '[127.0.0.1]:15432 [127.0.0.1]:5432', '[localhost]:16379 [localhost]:6379', '18080 [127.0.0.1]:8080']
duplicate_local_listen_port_in_config ssh_-G exit=0 parsed_localforward_count=2 err=[Pseudo-terminal will not be allocated because stdin is not a terminal.]
invalid_port_99999_localforward ssh_-G exit=255 err=[D:\\Cache\\temp\\tmp2v9hqlsf\\bad_forward line 2: Bad forwarding specification.]
ALL_ASSERTIONS_PASSED
```

输出把 `-G` 对转发参数的规范化格式完整展示了出来：3 条本地转发分别变成了 `[127.0.0.1]:15432 [127.0.0.1]:5432`、`[localhost]:16379 [localhost]:6379` 和裸端口保留形式 `18080 [127.0.0.1]:8080`（可见只要配置写了监听 IP/主机名就会被包上方括号 `[...]`，只写裸端口时就是纯数字开头）；另外两种转发分别有独立的键名 `remoteforward`（`['19090 [127.0.0.1]:9090']`）和 `dynamicforward`（`['[127.0.0.1]:11080']`），互不混在 `localforward` 里，所以统计本地转发只数 `localforward` 行数就很准。第二组追加命令行 `-L 28080:...` 后 `localforward` 从 3 条变成 **4 条**，且命令行的 `28080` 排在**第 1 位**——证明 `-L` 与配置是叠加而非覆盖。第三组对两个相同监听端口 `15432` 的配置，`ssh -G` 依然 `exit=0` 并列出 2 条（干跑不检查端口占用，只有真实连接才会冲突！所以务必配 `ExitOnForwardFailure yes`）。最后端口写 `99999` 时 `ssh -G` 返回 OpenSSH 致命退出码 `255` 并明确指出文件第 2 行 `Bad forwarding specification.`（stderr 里那行 `Pseudo-terminal will not be allocated...` 同样只是非交互环境的无害提示）。

## 落地使用建议：选对场景用对工具

端口转发配置写对只是第一关，上线不踩空隧道还需要 `ExitOnForwardFailure` 和正确的「远端目标视角」。

- 写隧道配置打算后台静默跑（`ssh -N` 无交互转发）：一定配 `ExitOnForwardFailure yes`——否则本地端口绑定失败时 ssh 进程照样活着但不转发任何流量，排障极其迷惑。
- 调 `LocalForward` 规则语法或本地端口有没有重复：先跑 `ssh -G` 检查 `localforward` 行数和规范化结果，零连接秒级验证；但 `-G` 过了不代表本地端口没被占用，启动前仍需端口空闲。
- 只临时转发一个端口调试（不想启动配置文件里的一堆转发）：别直接 `ssh -L ... 别名` 叠加（命令行 `-L` 是追加到配置转发列表前面的），改用精简配置或命令行临时写全需要的转发并跳过旧配置干扰。
- 把本地端口暴露给局域网其他电脑用（默认只绑 127.0.0.1 本机回环）：确认安全必要后在 `LocalForward` 写 `0.0.0.0:端口` 并配 `GatewayPorts clientspecified`，同时考虑防火墙放行风险。
