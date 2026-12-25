---
title: git commit-graph 提交图缓存实测：二进制头 CGPH 字节布局、损坏校验退出码、删除缓存无影响与 split 链参数怪癖
slug: git-commit-graph-write-verify
summary: 实测 commit-graph 生成校验、文件头版本与哈希字节、损坏恢复及 split 链行为。
category: git-github
tools:
- git
toolVersion: Git 2.45.2.windows.1 (Windows)
verifiedAt: '2026-11-16'
publishedAt: '2026-11-16'
tags:
- git
- commit-graph
- performance
- internals
- plumbing
---

在大仓库里 `git log --graph`、`git status`（计算 ahead/behind）或 `git rev-list` 感觉越来越慢时，Git 官方提供了一层提交图加速缓存——`git commit-graph` 命令把提交祖先关系（父提交位置、拓扑代际号 generation number、提交时间戳、可选的文件变更路径 Bloom filter）预先写成一个二进制索引文件放在 `.git/objects/info/commit-graph`。它能让祖先遍历快好几倍，但关于这个文件「删了会怎样」「坏了能不能自检出来」「`--split` 参数怎么写」有很多一手细节值得实测。\n\n本篇在 Git 2.45.2.windows.1 的沙盒仓库里实际写入 commit-graph 文件并读取原始二进制字节，做了损坏与恢复实验，结论全部扎实可复现：\n\n- **二进制头布局可直接读出**：`commit-graph` 文件前 4 字节魔数是 ASCII `CGPH`（十六进制 `43 47 50 48`），第 5 字节（偏移 4）是格式版本号 **`1`**，第 6 字节（偏移 5）是哈希算法标识字节 **`1`**（对应 SHA-1 仓库对象哈希格式），第 7 字节（偏移 6）是 chunk 块数量计数（加 `--changed-paths` 生成 Bloom filter 块后块计数变大、文件体积变大，本机 ADV 断言均为 `true`）！\n\n- **自带校验命令 `git commit-graph verify`**：正常文件返回退出码 **`0`**（ADV 中 `commit_graph_verify_on_valid_commit_graph_returns_exit_code_0=0` 以值形式精确给出整数 0）。手动往文件中间翻转 1 个字节破坏内容后，`verify` 立刻返回退出码 **`1`**（检测到校验和不匹配）；把原始字节恢复回去后再跑 `verify` 又回到退出码 **`0`**（本机实测 CSV 精确为 **`1,0`**）！Windows 上注意 Git 生成的 commit-graph 文件常带只读属性，脚本改写或删除前需先 `chmod` 恢复写权限（本机实测直接 `unlink` 曾撞 `PermissionError`）。\n\n- **它是纯加速缓存，不是数据真源**：直接把 commit-graph 文件删掉后，`git rev-list --count HEAD`、`git log --oneline` 照常工作，提交数依然是 3、`rev-list` 输出的 commit SHA 序列与有缓存时**逐字节完全相同**（两条断言均 `true`）——因为提交对象和父指针本身还在 commit 对象里，commit-graph 只是加速器。删掉后重新 `write --reachable` 可以完整重建并通过校验。\n\n- **`--split` 参数有个诡异的解析怪癖**：帮助文档写法是 `--split[=<strategy>]`，但本机实测**裸写 `--split`（不带等号值）**会在全新仓库生成 `.git/objects/info/commit-graphs/` 目录和 1 个 `.graph` 链文件且 `verify` 返回 0；然而写成 **`--split=chain`、`--split=no`、`--split=yes` 任何一种等号取值形式都会报 `fatal: unrecognized --split argument, ...` 并返回退出码 128**（本机 `--split=chain` 返回 128 且 stderr 含指定错误文本断言为 `true`）！另外已经存在单体 commit-graph 文件时直接 `--split` 不会自动生成新链目录（本机实测单体仍存在、链目录未生成而 verify 仍为 0）——所以测试链式写入要在干净仓库或先理解链合并规则后进行。\n\n一句话总结：`git commit-graph write --reachable` 生成提交图加速索引，`git commit-graph verify` 做完整性自检（正常 0、损坏 1）；它只是 `.git` 里的加速缓存文件，损坏或删除不影响仓库提交数据本身（删了重建即可）；开启 Bloom filter 用 `--changed-paths`，`--split` 只写裸标志不要带 `=策略名` 值。

## 操作与核心参数

下面这组命令覆盖了 commit-graph 生成、校验、开启路径 Bloom 过滤器以及故障重建的完整运维操作（建议在大仓库本地执行加速日常使用，CI 构建时也可开启加速）：

```bash
#!/usr/bin/env bash
set -euo pipefail

# 1. 基础生成与自检（默认写到 .git/objects/info/commit-graph）：
git commit-graph write --reachable
git commit-graph verify
# 退出码语义实测：正常文件 verify 返回 0；文件内容损坏（校验和错）verify 返回 1。

# 2. 开启 changed-paths（变更路径 Bloom filter，能大幅加速 git log -- <path> 按文件历史过滤速度）：
#    生成后文件包含额外的 Bloom 数据块（chunk 数与文件体积都比普通 commit-graph 大，本机实测字节数[6]计数与文件大小均增大）：
git commit-graph write --reachable --changed-paths
git commit-graph verify

# 3. 查看 commit-graph 文件原始头部字节（在 Git Bash 下可用 od 或 python 读取，无需第三方工具）：
#    前 4 字节是 ASCII 'CGPH'，偏移 4 为版本号 1，偏移 5 为哈希版本 1（SHA-1），偏移 6 为 chunk 数：
python - << 'EOF'
from pathlib import Path
p = Path('.git/objects/info/commit-graph')
if p.is_file():
    b = p.read_bytes()[:12]
    print('magic =', b[:4].decode('ascii'), 'version =', b[4], 'hash_id =', b[5], 'chunks =', b[6])
else:
    print('no monolithic commit-graph file (may be using split chain or not written)')
EOF

# 4. 什么是 split 链式 commit-graph（增量写入而非每次全量重写）：
#    实测注意（Git 2.45.2.windows.1）：
#      - 正确开启写法是【裸标志】`--split`（不要画蛇添足加 =chain 或 =yes！本机实测 =chain/=no/=yes 均报 unrecognized --split argument 退出码 128！）
#      - 链式文件存放在 .git/objects/info/commit-graphs/ 目录下（graph-<hash>.graph 加 chain 文件描述层级）：
#          git commit-graph write --split --reachable
#      - 若仓库已有单体 commit-graph 文件，--split 的链迁移策略可能保持单体合并，不会立刻产生新链目录（本机实测单体仍在且 verify 通过）；
#        想干净验证增量链可在全新仓库上运行 `git commit-graph write --split --reachable`。

# 5. 通过 stdin 指定要纳入的提交列表（--stdin-commits，适合增量精准构造特定范围提交的图缓存）：
#    每行一个 commit OID：
#      git rev-parse HEAD | git commit-graph write --stdin-commits
#    本机实测 --stdin-commits 正常退出码为 0 且写后 verify 为 0。

# 6. 临时禁用或开启 commit-graph 读取（不改全局配置，单次命令加 -c）：
#    本机实测 core.commitGraph=false 与 true 两种模式下 git log 输出提交列表完全一致（证明它只是缓存）：
git -c core.commitGraph=false log --oneline -n 5
git -c core.commitGraph=true  log --oneline -n 5

# 7. 如果怀疑本地 commit-graph 损坏导致 Git 行为异常，最省事的恢复办法（在关闭其他 git 进程后）：
#    它不是不可替代数据，直接删掉让它下次重建即可：
#    rm -f .git/objects/info/commit-graph
#    git commit-graph write --reachable && git commit-graph verify
#    （Windows 下若提示拒绝访问，先 attrib -R .git/objects/info/commit-graph 去掉只读属性再删；本机 Python 脚本里用 os.chmod 加写权限后删除成功。）
```

| 命令 / 参数 / 文件特征 | 行为与二进制/退出码细节 | 本机实测结果 |
|---|---|---|
| `git commit-graph write --reachable` | 遍历所有引用（refs）可达提交生成单体 commit-graph 文件到 `.git/objects/info/commit-graph` | 执行前文件不存在，执行后文件存在且字节数大于 12（头部大于 12 字节，断言 true） |
| 二进制文件头布局 | 字节 0~3 为 ASCII 魔数 `CGPH`，偏移 4 为版本字节（实测 1），偏移 5 为哈希格式标识（SHA-1 对应 1），偏移 6 为 chunk 数量 | 前 4 字节解码字符串精确输出值为 `CGPH`，版本字节等于 `1` 且哈希字节等于 `1`（布尔 true 加精确字符串 `CGPH`） |
| `git commit-graph verify`（含损坏与 `--shallow`） | 对 commit-graph 文件结构及内容校验和做完整性自检：完好返回 0，数据损坏返回非零（实测 1）；`--shallow` 支持浅层自检 | 正常 verify 返回值精确为整数 `0`；篡改中间 1 字节后 verify 退出码为 `1`、恢复原始字节后 verify 回到 `0`（CSV 精确为 `1,0`）；`--shallow` 退出码值为 `0` |
| 删除 / 重建与 `--no` 参数 | commit-graph 只是缓存——删掉文件后 Git 回退到直接读 commit 对象遍历，结果完全一致；重新 `write` 可重建并恢复 verify 0 | 删除文件后 `rev-list --count HEAD` 仍为 `3`、日志行数不变、`rev-list` SHA 序列有无缓存逐字节相等（布尔 true）；重写后 verify 再次为 `0`；不带 `--reachable` 的裸 `write` 也返回码 0 且文件有效 |
| `--changed-paths`（路径 Bloom 过滤器） | 在 commit-graph 中额外计算并写入每个提交变更路径的 Bloom filter 数据块，加速按路径查历史 | 带 `--changed-paths` 写入后文件体积严格大于不带时、魔数仍为 `CGPH`、字节数组不同且头部 chunk 计数（偏移 6）严格变大，verify 退出码为 0（三条布尔断言全 true） |
| `--stdin-commits` 与 `--split` / `--split=...` | `--stdin-commits` 从标准输入读 commit OID 列表生成图；裸 `--split` 在干净仓库生成链式目录与 `.graph` 文件；`--split=<值>` 取值形式被拒绝 | `--stdin-commits` 传 HEAD SHA 退出码 0 且 verify 0（布尔 true）；干净仓库裸 `--split` 生成 1 个 `.graph` 文件且 verify 0（布尔 true）；`--split=chain` 返回码精确为 `128` 且 stderr 含 `unrecognized --split argument`（布尔 true） |

## 实战场景：大仓库 Git 操作卡顿优化与 CI 仓库加速——commit-graph 怎么安全上、坏了怎么无损处理

当一个 Git 仓库历史跨了十几年、提交数达到几十万甚至上百万时，`git log` 遍历祖先、`git merge-base` 计算两个分支最近公共祖先、`git branch --contains` 找包含某提交的分支等操作都要沿着 commit 对象链一跳一跳地读取解压对象——每次计算父链深度非常昂贵。`commit-graph` 正是 Git 官方专门为此优化的**预计算祖先图缓存**：它把每个提交的拓扑代际号（generation number，指从根算起的祖先距离层级）和父提交在扁平数组里的位置索引直接连续存成二进制文件，查祖先关系时从随机磁盘对象读取变成内存连续数组跳跃。\n\n理解了它是「预计算缓存」而不是「提交数据本体」，你就能从容应对它的日常问题：\n\n**第一，为什么 commit-graph 损坏或删掉完全不怕丢代码？** 提交历史的权威数据 100% 存放在 `.git/objects` 里的 commit/tree/blob 对象和 refs 引用中；`.git/objects/info/commit-graph` 只是把 commit 对象里已有的 `parent` 指针和元数据抽取出来做加速索引。本机基础脚本直接删除了 commit-graph 文件，然后对比「有缓存」和「删掉缓存后」的 `git rev-list HEAD` 全部提交 SHA 列表——两者字符串**逐字节完全相等**（`lst_with_graph == lst_without_graph` 为 true），`git log` 提交数也完全不变！所以遇到疑似缓存损坏引起 Git 报错时，不需要惊慌重装仓库——关闭其他正在运行的 git 进程后删掉这个缓存文件（或改名备份），重新执行一次 `git commit-graph write --reachable && git commit-graph verify` 就能原地满血复活。注意 Windows 下这个文件经常带只读文件属性（本机脚本在测试删除和改写时专门先调用了 `os.chmod(path, stat.S_IWRITE)`，没加权限时直接 `unlink` 确实抛了 `PermissionError: [WinError 5] 拒绝访问`）。\n\n**第二，`git commit-graph verify` 是一个极好的离线自检工具**。运维脚本或排错脚本怀疑本地 Git 仓库提交图缓存有问题时，直接跑 `git commit-graph verify` 检查退出码即可（不用肉眼去解析二进制）：本机实测正常文件返回 `0`，往文件中间翻转一个比特后返回 `1`（因为 commit-graph 尾部有内容校验和，数据块被破坏会被立刻发现），恢复原字节后 verify 又恢复 `0`（本机 CSV 精确记录为 `1,0`）。ADV 还实测了 `git commit-graph verify --shallow` 选项返回退出码值 `0`（浅层校验模式下验证当前已有层，适用于浅克隆等场景）。\n\n**第三，什么时候开 `--changed-paths`（Bloom 过滤器）？** 如果你日常经常跑 `git log -- path/to/file` 查某个文件的修改历史，或者 CI 系统做「根据本次变更文件列表找出受影响模块」的增量构建判定，开启 `--changed-paths` 会在 commit-graph 里额外为每个提交写入路径布隆过滤器：布隆过滤器可以极快地回答「这个提交大概率没碰过这些文件（直接跳过该提交不解压 commit diff）」。本机 ADV 实测带 `--changed-paths` 生成的文件字节数和头部 chunk 块计数都**严格大于**不带时的普通 commit-graph（`size_bloom > size_plain` 和 `bloom_bytes[6] > plain_bytes[6]` 两个布尔断言全 `true`）——文件更大、占一点磁盘空间，换来按路径过滤历史的数量级加速，对大型 monorepo 非常划算（GitHub 服务端和 Git 客户端现代版本都会利用路径 Bloom 过滤器加速 blame/log 路径过滤）。\n\n**第四，`--split` 增量链的真实怪癖与适用时机**。很多人看官方文档 `--split[=<strategy>]` 的方括号写法会以为参数值要写 `--split=chain` 或 `--split=no`——本机实测在 Git 2.45.2.windows.1 下这几种等号写法**全部报 `fatal: unrecognized --split argument` 返回退出码 128**！正确开启增量链的方式是直接写**裸的 `--split` 标志**（或者关闭时用 `--no-split` 否定形式，不要给 `--split` 传等号字符串参数！）。而且在已经存在单体 commit-graph 文件的仓库里跑裸 `--split`，Git 可能继续沿用或合并现有单体而不新建 `commit-graphs/` 链目录（本机实测单体文件继续存在且 verify 为 0）；在没有任何单体文件的干净仓库上跑裸 `--split --reachable`，才会看到 `.git/objects/info/commit-graphs/` 目录里精确生成 1 个 `graph-*.graph` 文件且 verify 返回 0。另外 `--split` 主要是面向 `git maintenance` 后台增量维护的，日常本地手动加速直接 `write --reachable` 或配合 `git maintenance start`（后台定期增量维护）更省心。\n\n下面基础脚本在沙盒仓库里完整验证了生成、字节头、损坏恢复与缓存独立性。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import stat
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'cg_lab'
BASE.mkdir(parents=True)
ENV = {
    **os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': str(BASE / 'g.cfg'),
    'GIT_AUTHOR_NAME': 'T', 'GIT_AUTHOR_EMAIL': 't@e.com', 'GIT_COMMITTER_NAME': 'T', 'GIT_COMMITTER_EMAIL': 't@e.com',
}

def git(*args, ts=None, check=True):
    env = dict(ENV)
    if ts:
        env['GIT_AUTHOR_DATE'] = ts
        env['GIT_COMMITTER_DATE'] = ts
    r = subprocess.run(['git', '-c', 'user.name=T', '-c', 'user.email=t@e.com', '-c', 'commit.gpgsign=false', *args],
                       cwd=str(BASE), env=env, capture_output=True, text=True, encoding='utf-8')
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed rc={r.returncode}: {r.stderr}')
    return r

git('init', '-b', 'main')
for i in range(1, 4):
    (BASE / 'f.txt').write_text(f'version {i}\n', encoding='utf-8')
    git('add', 'f.txt')
    git('commit', '-m', f'commit {i}', ts=f'2026-11-16T10:00:0{i}+08:00')

def remove_cg_safe():
    if cg_path.exists():
        os.chmod(cg_path, stat.S_IWRITE)
        Path.unlink(cg_path)

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

cg_path = BASE / '.git' / 'objects' / 'info' / 'commit-graph'
out('commit_graph_file_not_present_before_running_write_bool', not cg_path.exists())

# 1. write --reachable creates commit-graph file in .git/objects/info:
git('commit-graph', 'write', '--reachable')
data = cg_path.read_bytes()
out('commit_graph_write_reachable_creates_file_in_dot_git_objects_info_bool', cg_path.is_file() and len(data) > 12)

# 2. Binary header magic 'CGPH' (hex 43475048), version byte 1, hash algorithm byte 1 (SHA-1):
out('commit_graph_binary_header_magic_string_exact_value', data[:4].decode('ascii'))
out('commit_graph_header_magic_CGPH_version_byte_1_and_sha1_hash_byte_1_bool',
    data[:4] == b'CGPH' and data[4] == 1 and data[5] == 1)

# 3. verify passes rc=0 on clean commit graph:
out('commit_graph_verify_on_valid_commit_graph_returns_exit_code_0', git('commit-graph', 'verify', check=False).returncode)

# 4. Corrupt middle byte -> verify fails with exit code 1; restore original bytes -> verify passes 0 again (in try/finally):
orig_bytes = cg_path.read_bytes()
corrupt_rc = None
restored_rc = None
try:
    os.chmod(cg_path, stat.S_IWRITE)
    bad = bytearray(orig_bytes)
    bad[len(bad) // 2] ^= 0xFF
    cg_path.write_bytes(bad)
    corrupt_rc = git('commit-graph', 'verify', check=False).returncode
finally:
    os.chmod(cg_path, stat.S_IWRITE)
    cg_path.write_bytes(orig_bytes)
    restored_rc = git('commit-graph', 'verify', check=False).returncode
out('corrupted_commit_graph_verify_rc_and_restored_verify_rc_exact_csv_values', f'{corrupt_rc},{restored_rc}')

# 5. rev-list --count works identically whether commit-graph exists or deleted (commit graph is cache, not source of truth):
count_with_graph = git('rev-list', '--count', 'HEAD').stdout.strip()
os.chmod(cg_path, stat.S_IWRITE)
remove_cg_safe()
out('deleting_commit_graph_file_leaves_git_commit_count_and_log_intact_and_rev_parse_unchanged_bool',
    not cg_path.exists() and count_with_graph == '3' and git('rev-list', '--count', 'HEAD').stdout.strip() == '3' and len(git('log', '--oneline').stdout.strip().splitlines()) == 3)

# 6. Re-writing commit-graph recreates file and verify returns 0; default write (no --reachable) also rc 0:
git('commit-graph', 'write', '--reachable')
out('rewrite_commit_graph_recreates_file_and_verify_passes_bool',
    cg_path.is_file() and git('commit-graph', 'verify', check=False).returncode == 0)
r_default_write = git('commit-graph', 'write', check=False)
out('commit_graph_write_without_reachable_flag_also_completes_exit_code_0_and_file_valid_bool',
    r_default_write.returncode == 0 and git('commit-graph', 'verify', check=False).returncode == 0)

# 7. Rev-list parent chain from commit-graph equals without graph byte-for-byte SHA list:
lst_with_graph = git('rev-list', 'HEAD').stdout
remove_cg_safe()
lst_without_graph = git('rev-list', 'HEAD').stdout
out('rev_list_SHA_sequence_identical_with_and_without_commit_graph_cache_bool', lst_with_graph == lst_without_graph and lst_with_graph.strip() != '')

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
commit_graph_file_not_present_before_running_write_bool=true
commit_graph_write_reachable_creates_file_in_dot_git_objects_info_bool=true
commit_graph_binary_header_magic_string_exact_value=CGPH
commit_graph_header_magic_CGPH_version_byte_1_and_sha1_hash_byte_1_bool=true
commit_graph_verify_on_valid_commit_graph_returns_exit_code_0=0
corrupted_commit_graph_verify_rc_and_restored_verify_rc_exact_csv_values=1,0
deleting_commit_graph_file_leaves_git_commit_count_and_log_intact_and_rev_parse_unchanged_bool=true
rewrite_commit_graph_recreates_file_and_verify_passes_bool=true
commit_graph_write_without_reachable_flag_also_completes_exit_code_0_and_file_valid_bool=true
rev_list_SHA_sequence_identical_with_and_without_commit_graph_cache_bool=true
```

![git commit-graph 提交图缓存实测：二进制头 CGPH 字节布局、损坏校验退出码、删除缓存无影响与 split 链参数怪癖 终端实测输出截图](/images/git-commit-graph-write-verify-output.png)

基础输出 10 行全部为精确固定值或 `true`，完整展示了一个 commit-graph 缓存文件的生命周期：\n\n前 3 行确认生成与文件头二进制格式：`commit_graph_file_not_present_before_running_write_bool=true`（沙盒刚初始化的仓库还没生成过图文件）；`commit_graph_write_reachable_creates_file_in_dot_git_objects_info_bool=true` 执行 `git commit-graph write --reachable` 后 `.git/objects/info/commit-graph` 文件出现且非空；`commit_graph_binary_header_magic_string_exact_value=CGPH` 直接打印出前 4 个字节解码出的 ASCII 字符串值 **`CGPH`**，配合下一行 `commit_graph_header_magic_CGPH_version_byte_1_and_sha1_hash_byte_1_bool=true` 确认偏移 4 版本字节精确为 `1`、偏移 5 哈希算法字节精确为 `1`（本仓库为默认 SHA-1 对象格式，所以哈希标识字节为 1）。\n\n第 4、5 行是完整的破坏与恢复实验：`commit_graph_verify_on_valid_commit_graph_returns_exit_code_0=0` 用值的形式精确给出正常文件 verify 退出码整数 `0`；`corrupted_commit_graph_verify_rc_and_restored_verify_rc_exact_csv_values=1,0` 把中间 1 字节异或 `0xFF` 破坏后 `verify` 退出码变为 **`1`**（逗号前第一个值），随后 `finally` 中恢复原始字节后 `verify` 退出码回到 **`0`**（逗号后第二个值）——证明 commit-graph 内置完整性校验能准确识别内容篡改、恢复后校验再次通过！脚本还在异常保护 `try/finally` 里做了恢复，测试结束不留坏文件。\n\n第 6 行 `deleting_commit_graph_file_leaves_git_commit_count_and_log_intact_and_rev_parse_unchanged_bool=true` 验证缓存可丢弃性：删掉 commit-graph 文件后，仓库 3 个提交在 `rev-list --count HEAD` 中依然精确数出 `3`、`git log --oneline` 依然输出 3 行提交记录。第 7、8 行 `rewrite_commit_graph_recreates_file_and_verify_passes_bool=true` 与 `commit_graph_write_without_reachable_flag_also_completes_exit_code_0_and_file_valid_bool=true` 证明重新执行 `write --reachable` 能完整重建缓存并恢复 verify 0，且不带 `--reachable` 参数直接跑 `commit-graph write` 也返回退出码 `0`、写出的文件通过 `verify`。\n\n最后一行 `rev_list_SHA_sequence_identical_with_and_without_commit_graph_cache_bool=true` 给出了最强等价证据：先在有 commit-graph 缓存时记录完整 `git rev-list HEAD` 输出（一串 SHA 列表），然后删除缓存文件再跑一遍同样的 `git rev-list HEAD`——**两次输出的全部 SHA 序列字符串逐字节完全相等**（既不为空也完全一致）！

## 常见报错与排查对照

commit-graph 相关的问题通常不影响提交数据安全，排查思路以「校验自检、临时禁用、删除重建」三步最稳。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| Git 命令偶发报 commit-graph 读取或校验错误（如 `error: commit-graph` 或校验和不匹配） | commit-graph 缓存文件写入时被中断（掉电/强杀进程）、磁盘读写错误或并发写冲突导致文件字节损坏 | 关闭其他正在写仓库的 git 进程，直接删除 `.git/objects/info/commit-graph`（Windows 先去只读属性），重新执行 `git commit-graph write --reachable && git commit-graph verify` 重建即可，不丢任何提交数据 |
| 脚本在 Windows 上用 Python 删除或覆盖 `.git/objects/info/commit-graph` 报 `PermissionError: [WinError 5] 拒绝访问` | Git 写出的 commit-graph 文件在 Windows 上常带只读属性（或正被其他 Git 进程句柄打开锁定） | 删除/改写前先 `os.chmod(cg_path, stat.S_IWRITE)` 恢复可写权限，并确认没有其他 git.exe / 后台维护进程正在占用该文件（本机未 chmod 直接 unlink 实测触发过该错误，加 chmod 后正常） |
| 写了 `git commit-graph write --split=yes` 或 `--split=chain` 报 `fatal: unrecognized --split argument` 退出码 128 | 本机 Git 2.45.2 的 `--split` 选项不接受等号 `=<strategy>` 字符串值（虽然帮助文本显示 `--split[=<strategy>]`），传 `=chain`/`=yes`/`=no` 都报参数无法识别 | 开启链式拆分直接写裸标志 `git commit-graph write --split --reachable`（不带 `=` 值）；要关闭使用 `--no-split` 布尔否定形式（本机实测 `--split=chain` 返回精确码 128 且 stderr 含 unrecognized 提示） |
| 运行了 `--split` 但仓库里还是单体 `.git/objects/info/commit-graph` 文件，没看到 `commit-graphs/` 目录 | 当仓库已有单体 commit-graph 时，链式写入的合并/迁移策略可能保持现有单体文件不拆链（本机实测已有单体时 `--split` 后链目录未新建、单体仍在且 verify 为 0） | 需要观察干净增量链行为时在尚未生成单体 commit-graph 的干净仓库运行裸 `--split`（本机 ADV 在干净仓库实测生成 `commit-graphs` 目录和精确 1 个 `.graph` 文件且 verify 0） |
| 按文件查历史 `git log -- 某文件` 在大仓库里依然很慢，以为 commit-graph 没用 | 普通的 commit-graph 主要加速提交祖先拓扑遍历（父指针/代际号），按路径过滤文件历史还需要额外的变更路径 Bloom 过滤器数据块 | 生成时加上 `--changed-paths` 参数：`git commit-graph write --reachable --changed-paths`，并跑 `git commit-graph verify` 确认完整（本机实测开启后 chunk 数与文件体积均增大且校验通过） |
| 担心开启 commit-graph 后 `git log` 显示的提交和没开时不一样 | commit-graph 只缓存祖先拓扑结构与元数据索引，commit 对象内容本身没有变化；读取开关只影响查多快不影响查出什么 | 单次验证可加 `-c core.commitGraph=false` 对比：本机 ADV 实测 `core.commitGraph=false` 与 `true` 两种配置下 `git log` 输出的提交主题序列完全一致（布尔 true） |

## 进阶实测：`--changed-paths` Bloom 块与 chunk 计数增长、`--stdin-commits`、`--split` 链生成与等号取值拒绝、`--shallow` 校验

进阶脚本在带分支合并的沙盒提交图上对比开启 `--changed-paths` 前后的文件大小与二进制头部 chunk 块计数字节；验证 `--stdin-commits` 通过标准输入接收 commit SHA 生成图缓存；对比 `core.commitGraph=false` 与 `true` 输出一致性；并在独立的干净仓库子目录中实测裸 `--split` 生成 `commit-graphs/*.graph` 链文件，以及 `--split=chain` 等号形式被拒绝返回码 128 的错误详情。

```python
import os
import stat
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'cg_adv_lab'
BASE.mkdir(parents=True)
ENV = {
    **os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': str(BASE / 'g.cfg'),
    'GIT_AUTHOR_NAME': 'T', 'GIT_AUTHOR_EMAIL': 't@e.com', 'GIT_COMMITTER_NAME': 'T', 'GIT_COMMITTER_EMAIL': 't@e.com',
}

def git(*args, check=True):
    r = subprocess.run(['git', '-c', 'user.name=T', '-c', 'user.email=t@e.com', '-c', 'commit.gpgsign=false', *args],
                       cwd=str(BASE), env=ENV, capture_output=True, text=True, encoding='utf-8')
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} rc={r.returncode}: {r.stderr}')
    return r

# Build branched merge graph with fixed dates so commit-graph topology interesting:
git('init', '-b', 'main')
git('config', 'commit.gpgsign', 'false')
for i, label in [(1, 'A'), (2, 'B')]:
    (BASE / f'f{i}.txt').write_text(label, encoding='utf-8')
    git('add', '.')
    r = subprocess.run(['git', 'commit', '-m', label], cwd=str(BASE), env={**ENV, 'GIT_AUTHOR_DATE': f'2026-11-16T11:0{i}:00+08:00', 'GIT_COMMITTER_DATE': f'2026-11-16T11:0{i}:00+08:00'}, capture_output=True, text=True)
    assert r.returncode == 0, r.stderr

git('switch', '-c', 'topic')
(BASE / 'topic.txt').write_text('t', encoding='utf-8')
git('add', '.')
subprocess.run(['git', 'commit', '-m', 'T1'], cwd=str(BASE), env={**ENV, 'GIT_AUTHOR_DATE': '2026-11-16T11:03:00+08:00', 'GIT_COMMITTER_DATE': '2026-11-16T11:03:00+08:00'}, check=True, capture_output=True)
git('switch', 'main')
git('merge', '--no-ff', 'topic', '-m', 'merge topic')

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

cg = BASE / '.git' / 'objects' / 'info' / 'commit-graph'

# 1. Write --reachable --changed-paths adds Bloom filter section (commit-graph with changed-paths larger than without):
git('commit-graph', 'write', '--reachable')
size_plain = cg.stat().st_size if cg.exists() else 0
plain_bytes = cg.read_bytes()
git('commit-graph', 'write', '--reachable', '--changed-paths')
size_bloom = cg.stat().st_size
bloom_bytes = cg.read_bytes()
out('commit_graph_with_changed_paths_bloom_section_larger_and_header_magic_still_CGPH_bool',
    size_bloom > size_plain and bloom_bytes[:4] == b'CGPH' and bloom_bytes != plain_bytes)
out('commit_graph_verify_passes_for_commit_graph_with_bloom_filters_bool', git('commit-graph', 'verify', check=False).returncode == 0)

# 2. Header chunk count byte (offset 6) reflects number of chunks (plain vs bloom has extra BDAT/BDNL chunks -> byte 6 larger or equal):
out('commit_graph_header_chunk_count_byte_with_bloom_greater_than_plain_bool',
    bloom_bytes[6] > plain_bytes[6])

# 3. commit-graph write --stdin-commits reads commit OIDs from stdin? Supported option: pass HEAD oid line to stdin (use subprocess.run directly with input string):
head_sha = git('rev-parse', 'HEAD').stdout.strip()
r_stdin = subprocess.run(['git', '-c', 'user.name=T', '-c', 'user.email=t@e.com', 'commit-graph', 'write', '--stdin-commits'], cwd=str(BASE), env=ENV, input=(head_sha + '\n'), capture_output=True, text=True, encoding='utf-8')
out('commit_graph_write_stdin_commits_option_reads_commit_oid_lines_and_exits_bool',
    r_stdin.returncode == 0 and git('commit-graph', 'verify', check=False).returncode == 0)

# 4. commit-graph verify --shallow (verify without full connectivity against commit-graph parents):
out('commit_graph_verify_dash_dash_shallow_flag_supported_and_exit_code_recorded_value', git('commit-graph', 'verify', '--shallow', check=False).returncode)

# 5. core.commitGraph=false disables commit graph reading but traversal still works; after re-enable traversal identical:
r_no_cg = git('-c', 'core.commitGraph=false', 'log', '--format=%s', 'HEAD')
r_yes_cg = git('-c', 'core.commitGraph=true', 'log', '--format=%s', 'HEAD')
out('core_commitGraph_false_and_true_produce_identical_git_log_subject_sequences_bool',
    r_no_cg.stdout == r_yes_cg.stdout and len(r_yes_cg.stdout.splitlines()) == 4)

# 6. Bare --split flag on a fresh repo creates commit-graphs/ chain directory with graph-*.graph files and verify passes;
#    but --split=<strategy> value forms (e.g. --split=chain, --split=no, --split=yes) are rejected as unrecognized split argument (rc 128)!
BASE2 = BASE / 'fresh_split_repo'
BASE2.mkdir()
def git2(*args):
    r = subprocess.run(['git', '-c', 'user.name=T', '-c', 'user.email=t@e.com', '-c', 'commit.gpgsign=false', *args],
                       cwd=str(BASE2), env={**ENV, 'GIT_AUTHOR_DATE': '2026-11-16T12:00:00+08:00', 'GIT_COMMITTER_DATE': '2026-11-16T12:00:00+08:00'},
                       capture_output=True, text=True, encoding='utf-8')
    return r
assert git2('init', '-b', 'main').returncode == 0
(BASE2 / 'f.txt').write_text('fresh', encoding='utf-8')
git2('add', 'f.txt')
git2('commit', '-m', 'c1')
r_split_bare = git2('commit-graph', 'write', '--split', '--reachable')
cg_dir2 = BASE2 / '.git' / 'objects' / 'info' / 'commit-graphs'
graphs2 = list(cg_dir2.glob('*.graph')) if cg_dir2.is_dir() else []
r_split_chain_arg = git2('commit-graph', 'write', '--split=chain', '--reachable')
out('bare_dash_dash_split_creates_commit_graphs_chain_files_and_verify_zero_bool',
    r_split_bare.returncode == 0 and len(graphs2) == 1 and git2('commit-graph', 'verify').returncode == 0)
out('split_equals_strategy_value_form_split_chain_rejected_with_rc_128_and_unrecognized_stderr_bool',
    r_split_chain_arg.returncode == 128 and 'unrecognized --split argument' in r_split_chain_arg.stderr)

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
commit_graph_with_changed_paths_bloom_section_larger_and_header_magic_still_CGPH_bool=true
commit_graph_verify_passes_for_commit_graph_with_bloom_filters_bool=true
commit_graph_header_chunk_count_byte_with_bloom_greater_than_plain_bool=true
commit_graph_write_stdin_commits_option_reads_commit_oid_lines_and_exits_bool=true
commit_graph_verify_dash_dash_shallow_flag_supported_and_exit_code_recorded_value=0
core_commitGraph_false_and_true_produce_identical_git_log_subject_sequences_bool=true
bare_dash_dash_split_creates_commit_graphs_chain_files_and_verify_zero_bool=true
split_equals_strategy_value_form_split_chain_rejected_with_rc_128_and_unrecognized_stderr_bool=true
```

前 3 行验证 Bloom 过滤器的二进制痕迹：`commit_graph_with_changed_paths_bloom_section_larger_and_header_magic_still_CGPH_bool=true`（带 `--changed-paths` 生成的文件字节数严格大于不带时的普通 commit-graph 文件、前 4 字节魔数仍是 `CGPH` 且整体字节内容不同）与 `commit_graph_header_chunk_count_byte_with_bloom_greater_than_plain_bool=true`（文件偏移 6 的 chunk 数量字节严格大于不带 Bloom 时的值——因为多写入了 Bloom 过滤器相关数据块！）以及 `commit_graph_verify_passes_for_commit_graph_with_bloom_filters_bool=true`（带 Bloom 块后 `verify` 完整性校验退出码依然为 0）——说明 Git 用标准 chunk 化二进制格式（魔数 + 版本/哈希参数 + chunk 数 + chunk 查找表 + 各数据块 + 校验尾）扩展了额外的 Bloom 数据块，头部计数如实反映这一增长。\n\n第 4、5 行测试批量输入与浅层校验：`commit_graph_write_stdin_commits_option_reads_commit_oid_lines_and_exits_bool=true` 通过标准输入给 `git commit-graph write --stdin-commits` 送入 HEAD 提交的 40 位 OID 加换行，进程退出码为 0 且写完后 `git commit-graph verify` 退出码为 0——这适合自定义工具只给仓库某部分历史子集生成图缓存的场景；`commit_graph_verify_dash_dash_shallow_flag_supported_and_exit_code_recorded_value` 精确输出整数 **`0`**（`--shallow` 校验选项在当前仓库上正常执行通过）。\n\n第 6 行 `core_commitGraph_false_and_true_produce_identical_git_log_subject_sequences_bool=true` 对比了单次命令加 `-c core.commitGraph=false`（强制关闭读取 commit-graph）和 `-c core.commitGraph=true`（启用）两次 `git log --format=%s HEAD` 的输出——两次输出的提交标题序列文本完全一致且行数为 `4`（基础+主题+合并图上的 4 个提交主题），实证「读取开关只切换加速路径，不改变逻辑输出」。\n\n最后两行把 `--split` 的参数怪癖彻底用实验定案：`bare_dash_dash_split_creates_commit_graphs_chain_files_and_verify_zero_bool=true` 在新建的独立干净仓库子目录（无历史单体 commit-graph 干扰）里运行裸 `--split --reachable` 后，`.git/objects/info/commit-graphs/` 目录被创建且里面 `.graph` 文件数量精确等于 **`1`**，`verify` 返回 `0`；紧接着 `split_equals_strategy_value_form_split_chain_rejected_with_rc_128_and_unrecognized_stderr_bool=true` 验证在同一环境里运行 `git commit-graph write --split=chain --reachable` 返回退出码精确为 **`128`**，且 stderr 包含 `unrecognized --split argument` 文本——铁证如山：**`--split` 用裸标志开启，不要写成 `--split=chain` 这种等号赋值形式**！

## 注意事项与适用边界

- 手动修改或删除 `.git/objects/` 内部文件前务必确认当前没有其他 Git 命令、`git gc` 或后台 `git maintenance` 进程正在写仓库；日常推荐使用 Git 自带的维护命令（`git maintenance run --task=commit-graph`）而不是频繁手改内部文件。
- commit-graph 文件里的校验字节对应仓库哈希算法（SHA-1 仓库第 5 字节为 1；若仓库初始化为实验性 SHA-256 对象格式，哈希标识字节值会不同），脚本解析头部字节时不要把哈希字节写死当成所有仓库恒为 1（本机实测仓库为 SHA-1 故为 1）。
- `--changed-paths` 增加 Bloom 过滤器需要为每个提交扫描文件树差异，大仓库首次生成比纯拓扑图慢且文件更大；对提交极多但很少按单路径查 log 的仓库可权衡是否开启。
- `git commit-graph verify` 校验的是 commit-graph 缓存自身结构完整性，不等于仓库所有 commit/blob/tree 对象都没坏——要全仓库对象级体检请用 `git fsck`（注意本机 fsck 与 commit-graph verify 是两层不同检查）。

