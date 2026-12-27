---
title: SSH known_hosts 主机密钥核验实战：变更排查、指纹比对与 ssh-keygen -F/-R/-H 实测
slug: ssh-known-hosts-changed
summary: 用两把真实 ed25519 密钥离线实测 known_hosts 查询、指纹比对、-H 哈希脱敏与 -R 删除的隐藏坑。
category: network-security
tools:
- openssh
toolVersion: OpenSSH_for_Windows_9.5p2 (ssh-keygen)
verifiedAt: '2026-12-18'
publishedAt: '2026-12-18'
tags:
- ssh
- security
- network
- cli
---

看到 `WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!` 或 `Host key verification failed.`，很多人的第一反应是网上随手搜一条命令把 `~/.ssh/known_hosts` 里的某一行删掉，甚至直接加 `-o StrictHostKeyChecking=no` 强连——后者等于亲手关掉了 SSH 防中间人攻击的闸门。

正确处理顺序应该是：**先用可信带外渠道核对服务器现在的真实主机密钥指纹 → 确认不是中间人劫持后 → 精确清理 known_hosts 里的旧条目**。而 `known_hosts` 文件本身也有不少实操细节：非 22 端口存成什么格式、`ssh-keygen -H` 哈希脱敏后还能不能查删、`-R` 删除留下的 `.old` 备份里到底有什么。下面不连任何外部 SSH 服务器，直接用本机 `ssh-keygen` 生成两把真实 ed25519 密钥当测试素材，把这些机制在临时目录里离线实测一遍。

## 操作与核心参数

known_hosts 日常查询、指纹核对、哈希脱敏与安全清理命令：

```bash
# 查询某主机在 known_hosts 中登记的条目（找到退出码 0，找不到退出码 1；输出首行可能是 # 注释行）
ssh-keygen -F example.com -f ~/.ssh/known_hosts

# 查看服务器端真实主机公钥指纹（在服务器本地或通过云控制台 VNC 执行）
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub

# 本地把 -F 找到的公钥提取到临时文件后算指纹，与上面服务器公布的 SHA256 指纹核对
ssh-keygen -lf /tmp/candidate_host_key.pub

# 非标准端口必须带方括号端口格式查询/删除
ssh-keygen -F '[example.com]:2222' -f ~/.ssh/known_hosts

# 确认指纹无误后删除旧条目（自动在同目录生成 .old 备份文件）
ssh-keygen -R example.com -f ~/.ssh/known_hosts

# 把 known_hosts 主机名哈希脱敏（同样会留下明文 .old 备份，确认无误后需处理备份）
ssh-keygen -H -f ~/.ssh/known_hosts
```

| ssh-keygen 子命令 | 功能与退出码语义 | 实测要点 |
|---|---|---|
| `-F 主机名 -f 文件` | 按主机名查匹配条目：找到退出码 0 并输出匹配行（可能带 `#` 注释行），找不到退出码 1 | 找到的行包含主机名、密钥算法与公钥体，可用于再算指纹；不会自动判断「服务器是否被换」 |
| `-lf 公钥文件` | 显示公钥位数、SHA256 指纹与注释/算法类型 | 实测默认指纹为 `SHA256:` 前缀加 43 字符的 Base64 摘要，比对两台密钥指纹是否一致最直观 |
| `-H -f 文件` | 把文件内主机名做哈希脱敏，把明文域名/IP 转成 HMAC-SHA1 哈希串 | 实测哈希后原文件搜不到明文主机名，但用明文主机名 `-F` 照样查到；同时留下含明文的 `.old` 备份 |
| `-R 主机名 -f 文件` | 删除该主机全部匹配条目，退出码 0 表示执行完成 | 删除后 `-F` 查找该主机返回退出码 1，其它主机不受影响；`.old` 备份仍保留被删内容 |
| `[host]:port` 条目格式 | 非默认 22 端口的 known_hosts 条目写法为 `[主机]:端口 密钥类型 公钥` | 查询/删除时传裸主机名匹配不到带端口条目，必须传完整的 `'[host]:port'` 字符串 |

## 基础实测：生成两把 ed25519 密钥离线验证 known_hosts 查询、变更模拟、哈希与删除

脚本在隔离临时目录里用系统自带的 `ssh-keygen` 生成两把独立的 ed25519 密钥对 `hostkey_a` 与 `hostkey_b`（无口令，仅作本地测试公钥数据），模拟 `example.test` 原本登记密钥 A 后因服务器重装变成了密钥 B 的场景，再依次执行 `-F` 查找与指纹核对、`-H` 哈希转换以及 `-R` 单主机删除，全程离线运行不发起任何网络连接，也不触碰真实用户目录下的 `~/.ssh`。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import subprocess, pathlib, shutil

ssh_keygen = shutil.which('ssh-keygen')
assert ssh_keygen, 'ssh-keygen not found'

def kg(*args):
    r = subprocess.run([ssh_keygen, *args], capture_output=True)
    return r.returncode, r.stdout.decode('utf-8', 'replace'), r.stderr.decode('utf-8', 'replace')

for name in ('hostkey_a', 'hostkey_b'):
    rc, out, err = kg('-q', '-t', 'ed25519', '-N', '', '-f', name, '-C', name)
    assert rc == 0, f'keygen failed: {err}'

pub_a_fields = pathlib.Path('hostkey_a.pub').read_text().split()
pub_b_fields = pathlib.Path('hostkey_b.pub').read_text().split()
line_a = f"example.test {pub_a_fields[0]} {pub_a_fields[1]}\n"
line_a2 = f"other.test {pub_a_fields[0]} {pub_a_fields[1]}\n"
kh = pathlib.Path('known_hosts')
kh.write_text(line_a + f"other.test {pub_b_fields[0]} {pub_b_fields[1]}\n", encoding='utf-8', newline='\n')

rc, out, _ = kg('-F', 'example.test', '-f', str(kh))
print(f'find_existing_host_exit={rc}')
assert rc == 0 and pub_a_fields[1] in out
print('find_existing_returns_registered_key=True')

rc_missing, out_missing, _ = kg('-F', 'unknown.example', '-f', str(kh))
print(f'find_unknown_host_exit={rc_missing}')
assert rc_missing == 1

# Fingerprint comparison between two keys
rc_f1, out_f1, _ = kg('-lf', 'hostkey_a.pub')
rc_f2, out_f2, _ = kg('-lf', 'hostkey_b.pub')
assert rc_f1 == 0 and rc_f2 == 0
fp1 = next(tok.split(':', 1)[1] for tok in out_f1.split() if tok.startswith('SHA256:'))
fp2 = next(tok.split(':', 1)[1] for tok in out_f2.split() if tok.startswith('SHA256:'))
print('fingerprints_are_sha256_base64_43_chars=' + str(len(fp1) == 43 and len(fp2) == 43))
print('two_host_keys_fingerprints_differ=' + str(fp1 != fp2))

# Simulate server reinstall: same hostname line now holds key B instead of key A
kh_changed = pathlib.Path('known_hosts_changed')
kh_changed.write_text(f"example.test {pub_b_fields[0]} {pub_b_fields[1]}\n" + f"other.test {pub_b_fields[0]} {pub_b_fields[1]}\n", encoding='utf-8')
rc_ch, out_ch, _ = kg('-F', 'example.test', '-f', str(kh_changed))
_, out_blob, _ = kg('-lf', 'hostkey_b.pub')
p_line = pathlib.Path('found_line.pub')
found_key_line = next(l for l in out_ch.splitlines() if l.strip() and not l.startswith('#'))
p_line.write_text(' '.join(found_key_line.split()[1:3]) + '\n')
_, out_found_fp, _ = kg('-lf', str(p_line))
fp_found = next(tok.split(':', 1)[1] for tok in out_found_fp.split() if tok.startswith('SHA256:'))
print('changed_host_found_line_matches_new_key=' + str(fp_found == fp2))
print('changed_host_fingerprint_differs_from_expected_old=' + str(fp_found != fp1))

# Hashing known_hosts via -H (note .old plaintext backup left next to file)
kh_h = pathlib.Path('kh_hashed')
kh_h.write_text(kh.read_text(encoding='utf-8'), encoding='utf-8')
rc_h, _, _ = kg('-H', '-f', str(kh_h))
assert rc_h == 0
h_text = kh_h.read_text(encoding='utf-8')
print('hashed_file_hides_plaintext_hostname=' + str('example.test' not in h_text and h_text.startswith('|1|')))
rc_hfind, out_hf, _ = kg('-F', 'example.test', '-f', str(kh_h))
assert rc_hfind == 0
print('hashed_file_find_by_plain_hostname_exit=0')
print('hash_command_leaves_plaintext_old_backup=' + str((pathlib.Path('kh_hashed.old').exists()) and 'example.test' in pathlib.Path('kh_hashed.old').read_text(encoding='utf-8')))

# Remove a host key with -R
kh_rm = pathlib.Path('kh_remove')
kh_rm.write_text(kh.read_text(encoding='utf-8'), encoding='utf-8')
rc_rm, out_rm, _ = kg('-R', 'example.test', '-f', str(kh_rm))
assert rc_rm == 0
rc_after, _, _ = kg('-F', 'example.test', '-f', str(kh_rm))
rc_other, _, _ = kg('-F', 'other.test', '-f', str(kh_rm))
print('remove_host_gone_exit=' + str(rc_after))
print('other_host_survives_remove=' + str(rc_other == 0))
print('remove_leaves_old_backup_with_removed_key=' + str('example.test' in pathlib.Path('kh_remove.old').read_text(encoding='utf-8')))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
find_existing_host_exit=0
find_existing_returns_registered_key=True
find_unknown_host_exit=1
fingerprints_are_sha256_base64_43_chars=True
two_host_keys_fingerprints_differ=True
changed_host_found_line_matches_new_key=True
changed_host_fingerprint_differs_from_expected_old=True
hashed_file_hides_plaintext_hostname=True
hashed_file_find_by_plain_hostname_exit=0
hash_command_leaves_plaintext_old_backup=True
remove_host_gone_exit=1
other_host_survives_remove=True
remove_leaves_old_backup_with_removed_key=True
```

![SSH known_hosts 主机密钥核验实战：变更排查、指纹比对与 ssh-keygen -F/-R/-H 实测 终端实测输出截图](/images/ssh-known-hosts-changed-output.png)

前三行确认最基本的查找语义：文件里存在的 `example.test` 用 `-F` 查找退出码为 `find_existing_host_exit=0`，且返回行里确实包含登记的公钥 A 本体；查找不存在的主机名时退出码为 `find_unknown_host_exit=1`（注意 `ssh-keygen` 这类工具退出码是 1 表示「未找到」属正常分支，不是程序崩溃，在 shell `set -e` 脚本里要用 `if ssh-keygen -F ...; then ... fi` 包住判断，别让脚本直接中断）。两把密钥的指纹都是标准 43 字符 Base64 摘要（`fingerprints_are_sha256_base64_43_chars=True`）且互不相同（`two_host_keys_fingerprints_differ=True`）。

中间四行模拟「服务器重装后主机密钥变了」：把 `example.test` 对应的那行公钥替换成密钥 B，再用 `-F example.test` 查出当前登记行并提取公钥算指纹。实测 `-F` 找到的行匹配新公钥 B（`changed_host_found_line_matches_new_key=True`），而新指纹与旧密钥 A 的指纹不同（`changed_host_fingerprint_differs_from_expected_old=True`）。这里有两个关键认识：**第一**，`ssh-keygen -F` 只是按名字查通讯录，它本身不知道外面真正的服务器现在用的是哪把钥匙，所以 SSH 客户端报 Host key 不匹配时，得拿客户端实际收到/期望的指纹跟服务器带外核实的指纹去比；**第二**，解析 `-F` 输出给程序用时一定要跳过 `#` 开头的注释行（比如 `# Host example.test found: line 1`），脚本里专门过滤了非注释行才避免把注释当成公钥去 `-lf`（实操中直接 `split('\n')` 取第一行就会中招）。

哈希部分验证 `-H`：执行后原文件里已经搜不到明文的 `example.test`（`hashed_file_hides_plaintext_hostname=True`），内容变成了以哈希标记开头的条目；但你仍然可以直接拿明文主机名 `example.test` 去 `-F` 查找，退出码正常为 `0`（`hashed_file_find_by_plain_hostname_exit=0`）。可是别忽略安全问题：`-H` 自动生成的 `kh_hashed.old` 备份文件里**依然完整保留着明文主机名和全部公钥**（`hash_command_leaves_plaintext_old_backup=True`）！如果你做哈希是为了不泄露内网主机拓扑，留着 `.old` 在同目录等于白做。

删除部分验证 `-R`：删除 `example.test` 后，再 `-F` 查它已经返回退出码 `1`（`remove_host_gone_exit=1` 指的是「删后再查找找不到的退出码」，删除动作本身脚本里断言了退出码为 0）；文件里另一台 `other.test` 完好无损仍能查到（`other_host_survives_remove=True`）。但同样，`.old` 备份里还留着刚被删掉的旧 key（`remove_leaves_old_backup_with_removed_key=True`）。

## 常见报错与排查对照

真实排障遇到 REMOTE HOST IDENTIFICATION HAS CHANGED 时，按下面场景对照处理：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 突然报 `REMOTE HOST IDENTIFICATION HAS CHANGED!` 且指纹变了 | 服务器刚重装系统/重装了 sshd 生成新 host key；IP 被重新分配给另一台机器；或真遇到中间人攻击 | 先通过云控制台 VNC/带外管理登录服务器跑 `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` 核对新 SHA256 指纹，确认一致后再 `ssh-keygen -R` 删旧条目重连 |
| 执行 `ssh-keygen -R example.com` 显示更新成功，但连非 22 端口仍报同样错误 | 非标准端口在 known_hosts 里记作 `[example.com]:2222`，裸主机名参数匹配不到它 | 把参数写完整带引号的 `'[example.com]:2222'` 再执行 `-F` 与 `-R` |
| known_hosts 开了 `HashKnownHosts yes` 全是乱码哈希，不敢手工删 | 主机名已被加盐哈希，肉眼和文本编辑器查找都搜不到域名/IP | 不要手工编辑哈希文件；直接用 `ssh-keygen -F 主机名` 定位（输出含行号与指纹）或用 `ssh-keygen -R 主机名` 自动精确清理 |
| 在 CI/CD 自动化脚本里连新机器报 `Host key verification failed.` | CI 容器每次构建是全新干净环境，known_hosts 为空，默认 StrictHostKeyChecking 会拒绝未知主机 | 把目标服务器公钥通过 `SSH_KNOWN_HOSTS` 变量写入受信任的 known_hosts 文件，或用 `ssh-keyscan` 抓取后与事先登记在 CI 变量里的指纹比对确认一致再使用，生产环境禁止长期全局 `StrictHostKeyChecking=no` |
| 删完 known_hosts 后安全扫描仍报目录里存有已废弃密钥 | `ssh-keygen -R` / `-H` 自动产生的 `.old` 备份文件未清理 | 确认新配置连接正常后删除 `~/.ssh/known_hosts.old`（操作前若担心误删可先把 `.old` 复制到离线安全位置留存） |

## 进阶实战：方括号端口查询、哈希文件直接 -R 与 .old 覆盖规律

进阶脚本用同样两把 ed25519 密钥测试三个进阶问题：同一文件里同时存在 `example.test`（默认端口）与 `[example.test]:2222`（非标准端口）时分别传裸主机名与方括号端口字符串查找会命中谁；对已经 `-H` 哈希脱敏过的文件直接执行 `ssh-keygen -R` 能否正确删除哈希条目；连续执行两次 `-R` 删除两台不同主机后 `.old` 备份里到底还剩谁的内容，以及一个主机名下有多条匹配记录时 `-F` 是否全部返回。

```python
import subprocess, pathlib, shutil

ssh_keygen = shutil.which('ssh-keygen')
assert ssh_keygen

def kg(*args):
    r = subprocess.run([ssh_keygen, *args], capture_output=True)
    return r.returncode, r.stdout.decode('utf-8', 'replace'), r.stderr.decode('utf-8', 'replace')

for name in ('srv_a', 'srv_b'):
    rc, _, err = kg('-q', '-t', 'ed25519', '-N', '', '-f', name, '-C', name)
    assert rc == 0, err

pa = pathlib.Path('srv_a.pub').read_text().split()
pb = pathlib.Path('srv_b.pub').read_text().split()
body_a = f"{pa[0]} {pa[1]}"
body_b = f"{pb[0]} {pb[1]}"

# 1. Non-standard SSH port bracket notation [host]:port
kh_port = pathlib.Path('kh_port')
kh_port.write_text(f"[example.test]:2222 {body_a}\nexample.test {body_b}\n", encoding='utf-8', newline='\n')
rc_plain, out_plain, _ = kg('-F', 'example.test', '-f', str(kh_port))
rc_bracket, out_br, _ = kg('-F', '[example.test]:2222', '-f', str(kh_port))
print('port_2222_plain_lookup_matches_only_default_entry=' + str(rc_plain == 0 and pa[1] not in out_plain and pb[1] in out_plain))
print('bracket_port_lookup_finds_2222_key=' + str(rc_bracket == 0 and pa[1] in out_br))

# 2. -R directly on hashed known_hosts: can ssh-keygen -R match hashed names?
kh_hash2 = pathlib.Path('kh_hash_rm')
kh_hash2.write_text(f"example.test {body_a}\nother.test {body_b}\n", encoding='utf-8')
rc_h, _, _ = kg('-H', '-f', str(kh_hash2))
assert rc_h == 0
rc_rm_hash, out_rm_h, err_rm_h = kg('-R', 'example.test', '-f', str(kh_hash2))
rc_f_rm, _, _ = kg('-F', 'example.test', '-f', str(kh_hash2))
rc_f_keep, _, _ = kg('-F', 'other.test', '-f', str(kh_hash2))
print(f'hashed_remove_exit={rc_rm_hash}')
print('hashed_remove_finds_and_removes_hashed_entry=' + str(rc_f_rm == 1 and rc_f_keep == 0))
print('hashed_remove_old_backup_created=' + str(pathlib.Path('kh_hash_rm.old').exists()))

# 3. Second -R overwrites .old backup (previous removed key lost from backup too)
kh_multi = pathlib.Path('kh_multi')
kh_multi.write_text(f"example.test {body_a}\nother.test {body_b}\n", encoding='utf-8')
kg('-R', 'example.test', '-f', str(kh_multi))
kg('-R', 'other.test', '-f', str(kh_multi))
old_txt = pathlib.Path('kh_multi.old').read_text(encoding='utf-8')
print('second_remove_overwrites_old_backup=' + str('example.test' not in old_txt and 'other.test' in old_txt))
print('multi_file_now_empty=' + str(kh_multi.read_text(encoding='utf-8').strip() == ''))

# 4. Multiple matching lines (duplicate keys / multi-address host) all listed by -F
kh_dup = pathlib.Path('kh_dup')
kh_dup.write_text(f"multi.test {body_a}\nother.test {body_b}\nmulti.test {body_b}\n", encoding='utf-8')
rc_d, out_d, _ = kg('-F', 'multi.test', '-f', str(kh_dup))
found_lines = [l for l in out_d.splitlines() if l.strip() and not l.startswith('#')]
print(f'multiple_entries_for_host_count={len(found_lines)}')
print('multiple_entries_all_returned=' + str(rc_d == 0 and len(found_lines) == 2))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
port_2222_plain_lookup_matches_only_default_entry=True
bracket_port_lookup_finds_2222_key=True
hashed_remove_exit=0
hashed_remove_finds_and_removes_hashed_entry=True
hashed_remove_old_backup_created=True
second_remove_overwrites_old_backup=True
multi_file_now_empty=True
multiple_entries_for_host_count=2
multiple_entries_all_returned=True
```

第一组测试直接纠正「`-R example.com` 万能」的错觉：当文件里同时有默认端口 `example.test`（存公钥 B）和 `[example.test]:2222`（存公钥 A）时，执行 `ssh-keygen -F example.test` 只匹配到了默认端口那条记录——返回的是公钥 B 而不包含公钥 A（`port_2222_plain_lookup_matches_only_default_entry=True`）；只有显式传 `'[example.test]:2222'` 才查到了 2222 端口的公钥 A（`bracket_port_lookup_finds_2222_key=True`）。SSH 客户端连 `-p 2222` 端口时 internally 查的就是带方括号端口的 host key，所以删默认条目根本解决不了 2222 端口的告警，必须带 `'[host]:port'`。

第二组验证了哈希文件能不能直接删：先用 `-H` 把 known_hosts 哈希化，再直接跑 `ssh-keygen -R example.test`，命令退出码为 `hashed_remove_exit=0`；删完后再用 `-F` 查 `example.test` 已经找不到了，同时另一台 `other.test` 还能正常查到（`hashed_remove_finds_and_removes_hashed_entry=True`）。原理是 `-R` 和 `-F` 查找时都会对目标主机名现场计算同样的 HMAC 哈希去比对条目，根本不需要你先把文件还原成明文。同样 `-R` 在哈希文件上也会生成 `.old` 备份（`hashed_remove_old_backup_created=True`），这个备份依然是哈希格式但同样保留了被删公钥。

第三组揭示了一个很少有人实测的 `.old` 覆盖陷阱：连续执行 `ssh-keygen -R example.test` 和 `ssh-keygen -R other.test` 删掉两台主机后，第二次 `-R` 直接用「刚删完第一台、还没删第二台」的状态**覆盖**了同一个 `.old` 文件——实测 `kh_multi.old` 里已经没有 `example.test` 而只剩 `other.test`（`second_remove_overwrites_old_backup=True`），主文件被清空（`multi_file_now_empty=True`）。换句话说 `.old` 永远只是**上一次操作前**的快照，不是操作日志！脚本批量清理多台机器的旧 key 前，务必自己先单独复制一份带时间戳的 known_hosts 备份，否则误删第一台的记录连 `.old` 都救不回来。

最后一组确认 `-F` 不会只返回第一行就完事：给 `multi.test` 登记两条不同公钥后，`-F` 返回码为 0，剔除注释行后实打实列出了 `multiple_entries_for_host_count=2` 条记录（`multiple_entries_all_returned=True`），而 `-R` 同样会一次性清掉该主机的全部匹配条目。

## 注意事项与适用边界

- 排查真实 `REMOTE HOST IDENTIFICATION HAS CHANGED` 时，未经带外指纹核实就去 `ssh-keygen -R` 删条目属于「把报警器关了」：如果 IP 已被分到陌生机器或链路被劫持，重连会把新机器直接当可信主机写进 known_hosts
- 本机用户级 `known_hosts` 默认在 `%USERPROFILE%\.ssh\known_hosts`（Windows）或 `~/.ssh/known_hosts`（Linux/macOS）；系统级 `ssh_known_hosts`（如 `/etc/ssh/ssh_known_hosts`）若也有冲突条目，只清理用户级文件可能不够，连接时用 `ssh -v` 看客户端实际读取了哪个文件
- 哈希后的 known_hosts 条目格式中每段哈希都带独立的随机盐，同一主机名出现两次哈希字符串也不同，所以不能靠比较两行字符串是否相等来去重，必须用 `ssh-keygen -F` 查询
- 企业堡垒机/跳板机场景建议让管理员统一维护系统级 `ssh_known_hosts` 或配置 `KnownHostsCommand` 动态获取受信主机公钥，比每人手工维护用户 known_hosts 更不容易误删误信
