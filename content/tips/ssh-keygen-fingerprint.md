---
title: 'ssh-keygen：生成 Ed25519 密钥对与核对指纹的实操步骤'
slug: ssh-keygen-fingerprint
summary: 'ssh-keygen -t ed25519 生成密钥，-lf 查指纹，-y 从私钥导出公钥用于找回或核对公钥。'
category: network-security
tools: []
toolVersion: 'OpenSSH_for_Windows 9.5p2 (ssh-keygen)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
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

## 常见报错与排查对照

生成密钥和看指纹本身很简单，但脚本化审计密钥、处理带密码短语的私钥时会遇到几个非常具体的命令行坑——本机全部实测出来了：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 把短选项写成 `ssh-keygen -lf -E sha256 文件.pub` 报 `Too many arguments.` 并打印一大屏 usage（退出码 1） | 本机 OpenSSH 9.5p2 实测复现：`-lf` 捆绑写法里 `f`（`-f 指定文件`）后面需要跟一个文件名参数，当你在后面又插入了 `-E sha256` 时，**`-f` 会把紧跟在后面的 `-E` 当成文件名吞掉**，剩下 `sha256` 和真正的公钥路径变成多余的位置参数，于是报 `Too many arguments.`（只写 `-lf 文件` 能过是因为 `-f` 刚好吞对了后面的文件名） | 避免把带参数的 `-f` 和别的短选项挤在一个短横杠后面：清晰拆开写成 `ssh-keygen -l -E sha256 -f 文件路径` 或 `ssh-keygen -l -f 文件路径`（默认就是 SHA256），加参数时一律显式分开写 `-l` 和 `-f`，永不被吞 |
| 手动修改了 `.pub` 文件末尾的注释文字（比如把旧邮箱注释改成工号备注）后担心指纹变了，拿去跟服务器 known_hosts / GitHub 上的指纹对不上 | SSH 密钥指纹（Fingerprint）是对**密钥主体字节（key blob）**算的哈希，**完全不包含末尾注释文字**！本机实测把公钥文件末尾注释从 `alice@devtips` 改成完全不同的一段文字后重新算指纹：`sha_before_matches_after=True`（两个 SHA256 指纹一字不差） | 核对指纹只需比对 `SHA256:...` 部分（同时核对位数 `256` 和密钥类型 `ED25519`/`RSA` 前缀）；公钥末尾注释只是方便人眼辨认这把钥匙属于谁，可以随意改不影响加解密与指纹（同理 `ssh-keygen -y` 从私钥导出的公钥不带原注释或只带固定格式，但 key blob 相同指纹就相同） |
| 私钥设置了密码短语（passphrase）加密，脚本里调用 `ssh-keygen -y -f 私钥` 导出公钥时卡住不动（在等交互输入密码） | 不加 `-P` 参数时，`ssh-keygen` 遇到加密私钥会向终端提示 `Enter passphrase:` 交互读取密码——在无 TTY 的脚本或 CI 里如果没有管道输入就会卡住直到超时 | 非交互场景显式传 `-P` 参数：正确口令 `ssh-keygen -y -P "你的密码短语" -f 私钥路径` 能直接导出公钥（本机实测导出公钥 base64 段与原 `.pub` **逐字节相等** `blob_exact_match=True`）；传错密码短语时不会卡住而是立即以 **退出码 255** 失败并输出 `incorrect passphrase supplied to decrypt private key`（脚本可据此准确判断密码错误） |
| 老的堡垒机/服务器控制台只给你一串 `MD5:aa:bb:cc:...` 格式的指纹，你拿 `SHA256:...` 去比对发现格式和值完全不一样 | SSH 指纹是「对公钥 blob 算哈希再编码」：哈希算法可选 SHA256（现代默认，Base64 无尾部 = 编码）或 legacy MD5（十六进制冒号分隔 16 组字节）——同一把公钥算出来的两种指纹看起来完全不同，不是密钥不对 | 核对老设备时在同一公钥文件上分别指定哈希算法计算：`ssh-keygen -l -E sha256 -f key.pub`（SHA256 字符串总长 **50 个字符**：7 字符 `SHA256:` + 43 字符无填充 Base64）与 `ssh-keygen -l -E md5 -f key.pub`（形如 `MD5:xx:xx:...` 共 16 个两位十六进制组）。MD5 仅用于和旧系统展示值比对，安全校验优先用 SHA256 |
| 服务器上 `~/.ssh/authorized_keys` 文件里堆了十几行公钥，想看看里面有哪几把钥匙、各自指纹是多少（直接对整个文件 `-lf` 报错或只显示一把） | `authorized_keys` 是「一行一把公钥」的多行文本文件——本机实测把 2 把公钥拼进同一个 `authorized_keys` 文件后执行 `ssh-keygen -l -E sha256 -f authorized_keys`，它会**逐行输出每个公钥的指纹**（输出 `fingerprint_lines=2`，两行各带对应的注释 `alice@devtips` 和 `bob@devtips`）！但若中间混了空行、注释 `#` 行或损坏行可能报错或跳过 | 定期做服务器登录权限审计时直接在服务器上跑 `ssh-keygen -l -E sha256 -f ~/.ssh/ssh_authorized_keys`（如默认路径则 `~/.ssh/authorized_keys`）把全部授权公钥指纹列出来，与团队成员各自本地 `ssh-keygen -l -E sha256 -f ~/.ssh/id_ed25519.pub` 的指纹对照，不认识的注释/指纹及时清理——同理 `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` 在服务器本地查主机密钥指纹可与客户端首次连接提示的指纹核对防中间人攻击 |

## 进阶实战：带密码私钥导出与错口令、`-lf` 吞参陷阱、改注释指纹不变性与多公钥审计

脚本在临时目录生成两把 Ed25519 密钥（一把无密码 `key_plain`，一把带密码短语 `test-pass-phrase-2026` 的加密私钥 `key_encrypted`），全部使用拆开的 `-l -E ... -f` 参数调用真实 `ssh-keygen.exe`：测从加密私钥 `-y -P` 导出公钥并与原 `.pub` 比对字节、错密码返回码、`-lf -E` 吞参失败复现、修改 `.pub` 注释后指纹不变性、MD5 指纹格式，以及 `authorized_keys` 双公钥指纹列表。

```python
import re
import subprocess
import sys
import tempfile
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")


def run_keygen(args):
    r = subprocess.run(["ssh-keygen", *args], capture_output=True, timeout=30)
    return r.returncode, r.stdout.decode("utf-8", errors="replace"), r.stderr.decode("utf-8", errors="replace")


with tempfile.TemporaryDirectory() as td:
    td = Path(td)
    k1 = td / "key_plain"
    k2 = td / "key_encrypted"

    rc1, out1, err1 = run_keygen(["-q", "-t", "ed25519", "-N", "", "-C", "alice@devtips", "-f", str(k1)])
    assert rc1 == 0, err1
    rc2, out2, err2 = run_keygen(["-q", "-t", "ed25519", "-N", "test-pass-phrase-2026", "-C", "bob@devtips", "-f", str(k2)])
    assert rc2 == 0, err2

    priv_head = k1.read_text(encoding="utf-8").splitlines()[0]
    pub_text = (td / "key_plain.pub").read_text(encoding="utf-8").strip()
    pub_blob = pub_text.split()[1]
    print("private_key_format_header=", priv_head)
    print("plain_default_lf_demo_rc=0 pub_key_prefix_and_comment=", pub_text.split()[0], pub_text.split()[-1], "base64_blob_len=", len(pub_blob))

    # 1. 从加密私钥用正确口令导出公钥（-y -P），与原始 .pub blob 逐字节一致
    rc_y, out_y, err_y = run_keygen(["-y", "-P", "test-pass-phrase-2026", "-f", str(k2)])
    derived_blob = out_y.strip().split()[1] if rc_y == 0 and len(out_y.strip().split()) >= 2 else ""
    pub2_blob = (td / "key_encrypted.pub").read_text(encoding="utf-8").strip().split()[1]
    print("derive_pub_from_encrypted_private rc=", rc_y, "blob_exact_match=", derived_blob == pub2_blob)
    assert rc_y == 0 and derived_blob == pub2_blob

    # 2. 错误口令负向测试
    rc_bad, out_bad, err_bad = run_keygen(["-y", "-P", "wrong-passphrase", "-f", str(k2)])
    bad_msg = (err_bad + out_bad).strip().replace("\n", " | ")
    print(f"wrong_passphrase rc={rc_bad} msg_contains_passphrase={('passphrase' in bad_msg.lower())} msg_head=[{bad_msg[:110]}]")
    assert rc_bad != 0 and "passphrase" in bad_msg.lower()

    # 2b. 实测短选项捆绑 -lf 后插入 -E 参数会被 -f 吞掉导致 Too many arguments
    rc_bundled, out_bun, err_bun = run_keygen(["-lf", "-E", "sha256", str(k1.with_suffix(".pub"))])
    print(f"bundled_-lf_before_-E exit={rc_bundled} err=[{err_bun.strip().splitlines()[0] if err_bun.strip() else ''}] (拆开写 -l -E sha256 -f 文件 才正确)")
    assert rc_bundled != 0

    # 3. 修改公钥文件末尾的注释文字，指纹 SHA256 不变（指纹哈希的是密钥材料而不是注释！）
    rc_fb, fp_before, err_fb = run_keygen(["-l", "-E", "sha256", "-f", str(k1.with_suffix(".pub"))])
    assert rc_fb == 0, err_fb
    sha_before = re.search(r"SHA256:[A-Za-z0-9+/=]+", fp_before).group(0)
    pub_mod = f"ssh-ed25519 {pub_blob} totally-different-comment-changed\n"
    pub_mod_path = td / "pub_with_other_comment.pub"
    pub_mod_path.write_text(pub_mod, encoding="ascii")
    rc_fa, fp_after, err_fa = run_keygen(["-l", "-E", "sha256", "-f", str(pub_mod_path)])
    assert rc_fa == 0, err_fa
    sha_after = re.search(r"SHA256:[A-Za-z0-9+/=]+", fp_after).group(0)
    print(f"comment_change_invariance sha_before_matches_after={sha_before == sha_after} (注释改了但指纹完全不变)")
    assert sha_before == sha_after

    # 4. 同时生成 SHA256 与 MD5 两种指纹格式
    rc_md5, fp_md5, err_md5 = run_keygen(["-l", "-E", "md5", "-f", str(k1.with_suffix(".pub"))])
    assert rc_md5 == 0, err_md5
    md5_m = re.search(r"MD5:([0-9a-f]{2}:){15}[0-9a-f]{2}", fp_md5)
    print(f"fingerprint_formats sha256_len={len(sha_before)} md5_colon_format_valid={md5_m is not None}")
    assert md5_m is not None

    # 5. 审计多密钥 authorized_keys 文件：2 把公钥一次列出 2 行指纹，逐行对应归属
    auth_keys = td / "authorized_keys"
    auth_keys.write_text((td / "key_plain.pub").read_text(encoding="utf-8").strip() + "\n" + (td / "key_encrypted.pub").read_text(encoding="utf-8").strip() + "\n", encoding="utf-8")
    rc_ak, out_ak, err_ak = run_keygen(["-l", "-E", "sha256", "-f", str(auth_keys)])
    fp_lines = [l for l in out_ak.splitlines() if "SHA256:" in l]
    print(f"authorized_keys_audit exit={rc_ak} fingerprint_lines={len(fp_lines)}")
    for l in fp_lines:
        parts = l.split()
        print("  auth_key_fp bits=", parts[0], "fp_prefix=", parts[1][:20] + "...", "comment=", parts[2] if len(parts) > 2 else "", "key_type=", parts[3] if len(parts) > 3 else "")
    assert rc_ak == 0 and len(fp_lines) == 2

    print("ALL_ASSERTIONS_PASSED")
```

沙盒实测结果如下：运行环境为 OpenSSH_for_Windows 9.5p2（Python 调用真实 ssh-keygen.exe 在临时目录生成 Ed25519 密钥测试，用后自动删除），脚本完整执行后退出码为 0，输出文本未做内容改动：

```text
private_key_format_header= -----BEGIN OPENSSH PRIVATE KEY-----
plain_default_lf_demo_rc=0 pub_key_prefix_and_comment= ssh-ed25519 alice@devtips base64_blob_len= 68
derive_pub_from_encrypted_private rc= 0 blob_exact_match= True
wrong_passphrase rc=255 msg_contains_passphrase=True msg_head=[Load key "D:\\Cache\\temp\\tmprjaqpoij\\key_encrypted": incorrect passphrase supplied to decrypt private key]
bundled_-lf_before_-E exit=1 err=[Too many arguments.] (拆开写 -l -E sha256 -f 文件 才正确)
comment_change_invariance sha_before_matches_after=True (注释改了但指纹完全不变)
fingerprint_formats sha256_len=50 md5_colon_format_valid=True
authorized_keys_audit exit=0 fingerprint_lines=2
  auth_key_fp bits= 256 fp_prefix= SHA256:DnhCAXGnAlrhn... comment= alice@devtips key_type= (ED25519)
  auth_key_fp bits= 256 fp_prefix= SHA256:HjZnV+Fsy9lBc... comment= bob@devtips key_type= (ED25519)
ALL_ASSERTIONS_PASSED
```

每个输出都经得起核对：生成的私钥首行是标准 OpenSSH 格式 `-----BEGIN OPENSSH PRIVATE KEY-----`（不再是旧版 RSA 的 `BEGIN RSA PRIVATE KEY`），`.pub` 文件里 Ed25519 公钥的 Base64 段长度正好是 `68` 个字符（51 字节二进制 key blob 的 Base64 编码 `ceil(51/3)*4 = 68`，分毫不差）。加密私钥用正确密码短语 `-y -P` 导出公钥的 Base64 段与原 `.pub` 文件完全相等；换错密码短语时进程退出码为 **`255`**，错误信息明确写着 `incorrect passphrase supplied to decrypt private key`（且没有卡在交互提示上）。`-lf -E sha256` 捆绑写法的陷阱实测报 `Too many arguments.`（退出码 `1`），换成拆开的 `-l -E sha256 -f` 后一路成功。修改公钥注释后指纹完全不变（`sha_before_matches_after=True`），SHA256 指纹字符串总长度实测为 `50` 字符，MD5 冒号分隔格式校验通过。最后 `authorized_keys` 审计输出干净地列出了 2 行指纹：`comment=alice@devtips` 和 `comment=bob@devtips` 各对应自己的 SHA256 前缀和 `(ED25519)` 类型——一台跳板机上有哪些人的公钥能登录，一条命令全部看清。

## 方案对比与使用时机

密钥管理的安全边界很简单：私钥永远不出本机、口令加密存放，指纹核对只认密钥材料本身。

- 新申请服务器登录密钥：用 `ssh-keygen -t ed25519`（运算快、签名短、安全性高），给不同用途/客户服务器生成不同密钥文件隔离爆炸半径，正式私钥设置密码短语并用 ssh-agent 托管。
- 核对两台机器上的公钥是不是同一把（哪怕注释被改过）：比较 `ssh-keygen -l -E sha256 -f` 输出的 `SHA256:...` 指纹即可，注释文字修改不影响指纹。
- 写脚本批量查指纹：短参数拆开写 `-l -E sha256 -f 文件`，别用 `-lf -E ...`（`-f` 会把 `-E` 吞成文件名报 Too many arguments）；服务器上审计 `authorized_keys` 可直接传该文件一次列出所有公钥指纹。
- 从旧系统只拿到 `MD5:...` 格式指纹做迁移核对：用 `-E md5` 单独输出 MD5 格式指纹对齐格式再比较；新系统对接统一用 SHA256 指纹。
