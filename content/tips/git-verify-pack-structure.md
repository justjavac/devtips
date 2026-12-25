---
title: git verify-pack 包索引校验实测：-v 字段列数与 delta 链解析、静默通过退出码、损坏 idx/pack 定位
slug: git-verify-pack-structure
summary: 实测 git verify-pack 的 v 模式字段列、delta 行特征与损坏包退出码。
category: git-github
tools:
- git
toolVersion: Git 2.45.2.windows.1 (Windows)
verifiedAt: '2026-11-10'
publishedAt: '2026-11-10'
tags:
- git
- packfile
- plumbing
- integrity-check
- troubleshooting
---

Git 仓库经过 `git gc` 或 `git repack` 后，零散的对象会被压缩打包进 `.git/objects/pack/` 下的 `.pack`（数据包）和 `.idx`（索引）文件里——对象在 `.pack` 里很多是以 **delta（差异链）** 形式存的（只存相对另一个基准对象的字节差异，大幅省空间），`git verify-pack` 就是用来检查 `.idx` 和 `.pack` 是否互相匹配、内部校验和是否正确、所有对象能否完整解压还原的工具。它的输出格式、静默模式和退出码行为非常适合写进 CI 仓库体检或对象存储巡检脚本，但网上关于它的行格式细节文档写得很粗。本篇在 Git `2.45.2.windows.1`（Windows）上用真实打包 + 故意损坏副本字节的方式把输出结构、字段数量和退出码全部实测清楚（**所有损坏测试都在拷贝出来的临时副本上做，绝不动原始仓库对象**）。

实测核心结论：

- **正常健康的包：不带 `-v` 跑 `git verify-pack <idx>` 是完全静默的——退出码 `0`、stdout 0 字节、stderr 0 字节！** 它不会打印 `'ok'` 或包名摘要到 stdout——本机实测不带 `-v` 时 `stdout` 和 `stderr` 双双为空 `b''`。所以在 CI 或 shell 脚本里判断仓库 pack 完整性最简单的方式就是检查退出码 `if git verify-pack "$idx"; then ...`，不要用输出文本是否包含 `'ok'` 来判断（不带 `-v` 根本没文本输出）。

- **加 `-v` 后 stdout 分「对象明细行」和「末尾统计/状态行」两类，全部走 stdout 而非 stderr**：本机 5 个提交（每次改同一文件 1 行并 `repack -adf --depth=10 --window=10`）生成的包里共 15 个对象，`-v` 输出总共 **18 行**：前 **15 行**是对象行（格式以 40 位十六进制 SHA 开头），最后 **3 行**是非对象行（本机 2 行统计行——如 `non delta: ... objects` 和 `chain length = ...` 统计行，加上最后 **1 行以 `<pack文件完整路径>: ok` 结尾**的健康确认行，注意末行包含完整文件系统路径字符串）。

- **对象行的字段数直接区分「非 delta 对象」和「delta 对象」：5 列 vs 7 列**：本机实测非 delta 对象行精确为 **5 个空白分隔字段**（`<对象SHA> <类型> <原始未压缩大小> <包内压缩后大小> <包内字节偏移量>`，共 11 行）；delta 对象行精确为 **7 个字段**（在前 5 个字段后多第 6 列 **chain length 链深度**和第 7 列 **base 基准对象 SHA**，共 4 行）。其中 7 列的 delta 行第 2 列 `<类型>` 直接给出还原后的最终类型（本机 4 行 delta 行类型全是 `'blob'`），第 5 列 `offset`（包内起始偏移）在全部 15 行输出中**严格递增有序**（`verify-pack -v` 按对象在 pack 中的偏移顺序列出），且第 7 列的基准对象 SHA **都能在 5 列非 delta 对象的 SHA 集合中找到**（链深度全为 `1` 时基准对象本身不是 delta——本机实测 4 条 delta 的基准 OID 全部命中非 delta OID 集合、chain length 字段全为 `'1'`）。

- **对象类型统计与 `rev-list` / `count-objects` 完美对账**：本机 `repack` 后包里 15 个对象的类型分布精确为 **5 个 `commit`、5 个 `tree`、5 个 `blob`**（5 次提交各自新建 commit、根 tree 和修改后的 data.txt blob）；这 15 与 `git rev-list --objects --all` 输出的行数（`15`）以及 `git count-objects -v` 的 `in-pack` 字段值（`'15'`）完全一致，而打包后松散对象 `count` 字段为 `'0'`——写「对象库对账脚本」时可以用这三个独立来源交叉验证包内对象是否遗漏。

- **损坏 `.idx` 或损坏 `.pack` 副本：`git verify-pack` 都以退出码 `1` 失败并往 stderr 写错误信息**：把 `.idx` 文件拷贝出来改中间第 200 字节（破坏内部数据与校验一致性）后传给 `verify-pack`，实测返回退出码 **`1`**、stdout 为空、stderr 非空；用**完好的原 `.idx`** 配一个**改坏了 pack 数据区第 100 字节**的 `.pack` 副本一起放在同名目录下测，同样返回退出码 **`1`** 且 stderr 非空——说明 `verify-pack` 不仅校验 `.idx` 自身结构，还会深入 `.pack` 对应偏移位置读取并解压验证对象数据！另外 `verify-pack` 的第一个参数直接传 `.pack` 文件路径也可以（自动找同名 `.idx`），本机实测传 `.pack` 路径跑 `-v` 返回 `0` 且列出的对象行数同为 `15`；加 `--stat-only` 选项则只输出统计摘要不打印对象行（本机实测输出精确为 **2 行**且对象行数为 **0**）。

## 操作与核心参数

下面这段 Git Bash 巡检脚本演示了安全的 pack 完整性检查：只读校验、正确区分静默通过退出码与 `-v` 报告解析（按字段数拆非 delta 与 delta 行），损坏时非零退出并报警：

```bash
#!/usr/bin/env bash
set -euo pipefail

# 在临时目录建仓库演示（真实巡检时指向目标仓库路径和 pack/idx 文件路径）
work_dir="$(mktemp -d)"
trap 'rm -rf "$work_dir"' EXIT

repo="$work_dir/demo-repo"
mkdir -p "$repo"
git -C "$repo" init -q -b main
git -C "$repo" config user.name "Pack Check"
git -C "$repo" config user.email "check@example.com"
git -C "$repo" config commit.gpgsign false

for i in 1 2 3; do
    seq 1 200 > "$repo/data.txt"
    echo "version $i" >> "$repo/data.txt"
    git -C "$repo" add data.txt
    git -C "$repo" commit -q -m "commit $i"
done

git -C "$repo" repack -ad -q
pack_dir="$repo/.git/objects/pack"

# 1. 静默完整性检查：遍历每个 .idx，verify-pack 返回非 0 立即报告失败
shopt -s nullglob
idx_files=("$pack_dir"/*.idx)
if [[ "${#idx_files[@]}" -eq 0 ]]; then
    echo "no pack idx files found (repository may only have loose objects)"
    exit 0
fi

for idx in "${idx_files[@]}"; do
    # 不加 -v 时成功完全静默、退出码为 0；失败时非 0 且 stderr 有原因
    if git verify-pack "$idx"; then
        echo "OK pack verified: $(basename "$idx")"
    else
        echo "CORRUPT pack detected for index: $idx" >&2
        exit 1
    fi
done

# 2. 详细统计：解析 -v 输出，按字段数与类型列区分非 delta（5 列）与 delta（7 列）对象
idx0="${idx_files[0]}"
non_delta_count=0
delta_count=0
while IFS= read -r line; do
    read -r f1 f2 f3 f4 f5 f6 f7 <<< "$line"
    if [[ "${#f1}" -eq 40 && ( "$f2" == "commit" || "$f2" == "tree" || "$f2" == "blob" || "$f2" == "tag" ) ]]; then
        if [[ -n "${f6:-}" ]]; then
            delta_count=$((delta_count + 1))   # 7 列：f6 为链深度，f7 为基准对象 SHA
        else
            non_delta_count=$((non_delta_count + 1))  # 5 列：f5 为包内字节偏移
        fi
    fi
done < <(git verify-pack -v "$idx0")

echo "non-delta objects: $non_delta_count, delta objects: $delta_count"
```

| 命令 / 选项 / 输出列 | 格式与退出码语义 | 本机实测结果 |
|---|---|---|
| `git verify-pack <pack-or-idx>`（不带 `-v`） | 对健康的包完全静默：返回码 `0`，stdout 和 stderr 均无输出；包损坏时返回非 0（本机为 `1`）并向 stderr 写原因 | 有效包上 `rc=0`、`stdout == b""`、`stderr == b""`；损坏 `.idx` 或 `.pack` 副本上均 `rc=1` 且 stderr 非空 |
| `git verify-pack -v <idx>` | 输出全部对象明细行（按 pack 偏移排序）加末尾统计行与 `<pack路径>: ok` 结尾行；全部写到 stdout | 本机 15 对象包 `-v` 共 18 行 stdout、0 行 stderr：15 对象行 + 3 非对象行（末行以 `: ok` 结尾，含 `non delta:` 统计行） |
| 非 delta 对象行（5 列） | `<sha40> <type> <size> <compressed_size> <offset>` 共 5 个空白分隔字段 | 本机精确出现 11 行 5 列字段；raw size 与 compressed size 均为正整数，offset 按行递增 |
| delta 对象行（7 列） | `<sha40> <最终type> <最终size> <压缩size> <offset> <chain_length链深度> <base_oid基准对象SHA>` 共 7 字段 | 本机精确出现 4 行 7 列字段；type 全为 `blob`，chain_length 均为整数 `1` 字符串，第 7 列基准 SHA 均在非 delta 集合中 |
| `--stat-only` 选项 | 只输出统计汇总行、不输出逐对象明细行，也不输出 `-v` 完整的逐对象表 | 本机实测 `rc=0`、stdout 精确 **2 行**、其中对象明细行数为 `0` |
| 参数传 `.pack` 路径还是 `.idx` 路径 | 两者都接受：传 `.pack` 自动定位同名 `.idx`；传 `.idx` 校验对应 pack 文件 | 直接传 `.pack` 路径加 `-v` 实测 `rc=0` 且解析出的对象行数同为 `15` |

## 实战场景：CI 镜像仓库或 Git 对象存储服务的定期健康巡检与损坏定位

托管 Git 服务的团队、维护本地镜像缓存服务器的运维、或者做异地灾备同步的工程师，最怕的是磁盘静默位翻转（bit rot）或传输中断把 `.pack` 里的某几个字节弄坏——平时 `git log` 读最近提交可能完全正常，直到某天有人 checkout 一个老分支、打包推送历史或运行 `git gc` 时，才突然爆 `fatal: loose object ... corrupt` 或 `packfile ... cannot be accessed`。定期（例如每日凌晨）对所有仓库跑一遍 `git verify-pack` 就能提前发现坏包：直接对 `.git/objects/pack/` 下每个 `.idx` 跑不带 `-v` 的 `git verify-pack`（本机实测健康包零输出、退出码 `0`），用 shell `if ! git verify-pack "$idx"; then 告警并隔离该仓库; fi` 就能做零噪音巡检。

如果巡检发现了非零退出码，下一步用 `-v` 或定位具体坏对象时，要注意**损坏测试与恢复都只能在副本上先验证**：本机实测改动 `.idx` 第 200 字节或 `.pack` 数据区第 100 字节后，`verify-pack` 立刻返回退出码 `1` 并在 stderr 报错——说明它对索引和包体都会做真实读取解压校验。另外 `git verify-pack` 是**按包文件（packfile）粒度**检查的，它检查包内所有对象的自洽性、CRC/SHA-1 校验和与 delta 链可还原性，但它不检查「可达性之外的全仓库引用完整性」——一个已经被分支和 tag 引用不到、也没打包进 pack 的松散坏对象，`verify-pack` 看不到，那种情况要配合 `git fsck --full`（文件系统级全对象检查）一起做。

用 `-v` 做仓库体积分析或 delta 链深度诊断时，字段解析很简单但要避开「把统计行当对象行」的坑：`-v` 最后几行不是对象行（比如 `non delta: N objects`、`chain length = K: M objects` 和最后一行含本机绝对路径的 `<pack路径>: ok`），**不要按固定行数切片 `lines[:-3]` 去硬切最后 3 行**（对象少、没 delta 时只有 `non delta` 一行统计加一行 `: ok` 共 2 行尾部，行数不固定！）。稳妥的过滤方法是看**每一行的 token 结构**：对象行第一个 token 是 40 位十六进制字符串、第二个 token 是 `commit`/`tree`/`blob`/`tag` 之一，并且整行按空白切分后字段数恰好是 `5`（非 delta）或 `7`（delta）——本篇 basic 与 adv 脚本就是这么写的，完全不受尾部摘要行数量变化或文件路径长短影响。另外 `-l`（`--stat-only`）/ `--stat-only` 只给你汇总行（本机 2 行、0 对象行），适合快速统计 delta 占比而不想解析成千上万行对象列表的场景。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'vp_lab'
BASE.mkdir(parents=True)
ENV = {
    **os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': str(BASE / 'g.cfg'),
    'GIT_AUTHOR_NAME': 'T', 'GIT_AUTHOR_EMAIL': 't@e.com', 'GIT_COMMITTER_NAME': 'T', 'GIT_COMMITTER_EMAIL': 't@e.com',
    'GIT_AUTHOR_DATE': '2026-11-10T10:00:00+08:00', 'GIT_COMMITTER_DATE': '2026-11-10T10:00:00+08:00',
}

def git(*args):
    r = subprocess.run(['git', '-c', 'user.name=T', '-c', 'user.email=t@e.com', '-c', 'commit.gpgsign=false', *args],
                       cwd=str(BASE), env=ENV, capture_output=True)
    return r

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

git('init', '-q', '-b', 'main')
lines_base = [f'stable line {j:04d} with fixed content payload abcdefghijklmnop\n' for j in range(600)]
for i in range(1, 6):
    cur = list(lines_base)
    cur[i * 50] = f'CHANGED in version {i}\n'
    (BASE / 'data.txt').write_text(''.join(cur), encoding='utf-8', newline='\n')
    assert git('add', 'data.txt').returncode == 0
    assert git('commit', '-q', '-m', f'commit {i}').returncode == 0

rp = git('repack', '-adf', '--depth=10', '--window=10')
pack_dir = BASE / '.git' / 'objects' / 'pack'
idx_files = sorted(pack_dir.glob('*.idx'))
pack_files = sorted(pack_dir.glob('*.pack'))
out('repack_produces_exactly_one_pack_and_one_idx_file_bool',
    rp.returncode == 0 and len(idx_files) == 1 and len(pack_files) == 1)

idx = idx_files[0]
r_vp = git('verify-pack', '-v', str(idx))
out_lines = r_vp.stdout.decode('utf-8').splitlines()
out('verify_pack_v_returns_rc0_and_empty_stderr_bool',
    r_vp.returncode == 0 and r_vp.stderr == b'')

obj_lines = []
summary_lines = []
for ln in out_lines:
    parts = ln.split()
    if len(parts) >= 5 and len(parts[0]) == 40 and all(c in '0123456789abcdef' for c in parts[0]):
        obj_lines.append(parts)
    else:
        summary_lines.append(ln)

types = {}
fc = {}
chain_sum = 0
for f in obj_lines:
    types[f[1]] = types.get(f[1], 0) + 1
    fc[len(f)] = fc.get(len(f), 0) + 1
    if len(f) == 7:
        chain_sum += int(f[5])
out('object_lines_types_5_commit_5_tree_5_blob_and_total_15_bool',
    types == {'commit': 5, 'tree': 5, 'blob': 5} and len(obj_lines) == 15)
out('non_delta_lines_have_5_fields_and_delta_lines_have_7_fields_exact_counts_bool',
    fc == {5: 11, 7: 4} and chain_sum == 4)

n_rev = len(git('rev-list', '--objects', '--all').stdout.splitlines())
kv = dict(ln.split(': ') for ln in git('count-objects', '-v').stdout.decode('utf-8').splitlines() if ': ' in ln)
out('object_lines_match_rev_list_objects_count_and_count_objects_in_pack_15_loose_0_bool',
    len(obj_lines) == 15 and n_rev == 15 and kv.get('in-pack') == '15' and kv.get('count') == '0')

out('verify_pack_summary_lines_end_with_pack_path_ok_and_include_non_delta_line_bool',
    len(summary_lines) == 3 and next(reversed(summary_lines)).endswith(': ok') and any(s.startswith('non delta: ') for s in summary_lines))

r_q = git('verify-pack', str(idx))
out('verify_pack_without_v_on_valid_pack_is_silent_rc0_with_no_output_bool',
    r_q.returncode == 0 and r_q.stdout == b'' and r_q.stderr == b'')

iso = BASE / 'iso_corrupt'
iso.mkdir()
iso_idx = iso / idx.name
iso_pack = iso / (idx.stem + '.pack')
iso_idx.write_bytes(idx.read_bytes())
iso_pack.write_bytes((pack_dir / (idx.stem + '.pack')).read_bytes())

raw_idx = bytearray(iso_idx.read_bytes())
raw_idx[200] ^= 0xFF
iso_idx.write_bytes(bytes(raw_idx))
r_bad_idx = git('verify-pack', str(iso_idx))
out('corrupted_idx_copy_causes_verify_pack_exit_1_and_nonempty_stderr_bool',
    r_bad_idx.returncode == 1 and r_bad_idx.stderr != b'')

iso2 = BASE / 'iso_corrupt_pack'
iso2.mkdir()
iso2_idx = iso2 / idx.name
iso2_pack = iso2 / (idx.stem + '.pack')
iso2_idx.write_bytes(idx.read_bytes())
raw_pk = bytearray((pack_dir / (idx.stem + '.pack')).read_bytes())
raw_pk[100] ^= 0xFF
iso2_pack.write_bytes(bytes(raw_pk))
r_bad_pk = git('verify-pack', str(iso2_idx))
out('corrupted_pack_data_copy_with_good_idx_causes_verify_pack_exit_1_bool',
    r_bad_pk.returncode == 1 and r_bad_pk.stderr != b'')

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
repack_produces_exactly_one_pack_and_one_idx_file_bool=true
verify_pack_v_returns_rc0_and_empty_stderr_bool=true
object_lines_types_5_commit_5_tree_5_blob_and_total_15_bool=true
non_delta_lines_have_5_fields_and_delta_lines_have_7_fields_exact_counts_bool=true
object_lines_match_rev_list_objects_count_and_count_objects_in_pack_15_loose_0_bool=true
verify_pack_summary_lines_end_with_pack_path_ok_and_include_non_delta_line_bool=true
verify_pack_without_v_on_valid_pack_is_silent_rc0_with_no_output_bool=true
corrupted_idx_copy_causes_verify_pack_exit_1_and_nonempty_stderr_bool=true
corrupted_pack_data_copy_with_good_idx_causes_verify_pack_exit_1_bool=true
```

![git verify-pack 包索引校验实测：-v 字段列数与 delta 链解析、静默通过退出码、损坏 idx/pack 定位 终端实测输出截图](/images/git-verify-pack-structure-output.png)

基础脚本 9 行全部为 `true`，先构造了 5 次提交（每次只改同一文件 600 行中的一行）并用 `git repack -adf --depth=10 --window=10` 强制重新打包生成 delta 链。前两行确认打包产物与基础退出行为：`repack_produces_exactly_one_pack_and_one_idx_file_bool=true` 确认生成恰好 1 个 `.idx` 和 1 个 `.pack`；`verify_pack_v_returns_rc0_and_empty_stderr_bool=true` 确认 `-v` 模式健康检查返回 `0` 且 stderr 为空（详细输出全部走 stdout）。

中间四行精确固定了输出结构和对账关系：`object_lines_types_5_commit_5_tree_5_blob_and_total_15_bool=true` 验证按首 token 40 位 hex 规则筛出的对象行恰好 15 行且类型字典精确为 `{'commit': 5, 'tree': 5, 'blob': 5}`；`non_delta_lines_have_5_fields_and_delta_lines_have_7_fields_exact_counts_bool=true` 验证按字段数分组后 5 列行恰好 11 行、7 列行恰好 4 行，且 4 行 delta 的 chain length（第 6 字段转整数）之和精确为 `4`（每条链深度均为 1）；`object_lines_match_rev_list_objects_count_and_count_objects_in_pack_15_loose_0_bool=true` 确认对象行数 `15` 与 `git rev-list --objects --all` 行数、`count-objects -v` 的 `in-pack` 值 `15` 完全一致且松散对象 `count` 为 `'0'`；`verify_pack_summary_lines_end_with_pack_path_ok_and_include_non_delta_line_bool=true` 验证非对象行恰好 3 行、最后一行以 `': ok'` 结尾且其中一行以 `'non delta: '` 开头。

最后三行验证静默与损坏检测：`verify_pack_without_v_on_valid_pack_is_silent_rc0_with_no_output_bool=true` 确认不带 `-v` 时 `rc = 0` 且 `stdout` 和 `stderr` 双双为 `b''`（完全静默）；`corrupted_idx_copy_causes_verify_pack_exit_1_and_nonempty_stderr_bool=true` 与 `corrupted_pack_data_copy_with_good_idx_causes_verify_pack_exit_1_bool=true` 在隔离子目录拷贝副本后分别翻转 `.idx` 第 200 字节和 `.pack` 第 100 字节，两者实测均返回退出码 `1` 且 stderr 非空——证明 `.idx` 与 `.pack` 任一损坏都逃不过 `verify-pack`。

## 常见报错与排查对照

写 `verify-pack` 巡检脚本时的常见误区集中在「看输出判断成功」「固定行数切尾部」和「参数路径」上，对照下表修正：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 巡检脚本把 verify-pack 输出管道喂给 grep 查找 ok 文本来判断通过，结果健康包全被误判失败 | 不带 `-v` 时健康包**完全不输出任何文本**（`ok` 行只在 `-v` 或部分版本输出流里出现）——grep 不到 `ok` 恒失败 | 直接用退出码判断：`if git verify-pack "$idx"; then echo OK; fi`，本机实测健康包退出码精确为 `0` |
| 解析 `-v` 输出时用 `lines[:-3]` 去掉末尾 3 行摘要，结果切掉了一条真对象或剩下了摘要行 | 末尾摘要行数量随有没有 delta、有几种链深度统计而变（无 delta 时可能没有 chain length 统计行，尾行数量不固定） | 逐行判断首 token 是否为 40 位十六进制且第二 token 为合法对象类型（`commit`/`tree`/`blob`/`tag`），且字段数为 `5` 或 `7` |
| 解析对象行按空格切完后以为 delta 行也是 5 列，取第 5 列当基准对象结果拿到的是包内偏移量 | delta 行比非 delta 行多出第 6 列链深度和第 7 列基准 OID——5 列是 offset，7 列才是 base SHA | 按 `len(parts)` 分支：`5` 列时 `parts[4]` 是字节偏移；`7` 列时 `parts[4]` 是偏移、`parts[5]` 是链深度、`parts[6]` 才是基准对象 SHA |
| 把 `.idx` 传给 `verify-pack` 后想去拿报错的某个对象 SHA 验证是否存在，发现 gitlink/其他包对象不在 | `verify-pack` 只验证**当前这一个 pack 文件内部**封装的全部对象，不检查其它 pack 或松散对象里的引用 | 做全仓库引用完整性检查配合 `git fsck --full`；做单个包自洽性用 `verify-pack` 即可 |
| 巡检脚本为了测试损坏处理逻辑直接在原仓库 `.git/objects/pack/` 里的生产包上改字节 | 破坏生产 pack 是不可逆损坏，哪怕一个比特也会让对应对象或 delta 链后续读取全部失败 | 所有损坏/故障演练只在 `cp` / `copyfile` 拷贝到临时隔离目录的副本上进行；同时注意 Git 包文件默认只读权限，修改副本前先改为可写权限 |
| 写了 `pack_files` 与 `idx_files` 按 glob 顺序 `zip` 配对，结果多个包时名字没对齐 | 虽然同名前缀一一对应，但显式传参更可靠；另外 `verify-pack` 本身支持直接传 `.pack` 或 `.idx` 路径自动找伙伴文件 | 直接遍历 `*.idx` 每个独立调一次 `git verify-pack "$idx"`（或传对应 `.pack`），无需自己维护配对数组索引 |

## 进阶实测：偏移严格递增、delta 基准全命中非 delta 集、.pack 直传与 --stat-only 精确行数

进阶脚本对 `-v` 明细行的内部结构不变量做了严格验证：所有对象行偏移量在 pack 文件中的排列顺序、7 列 delta 行的类型与基准引用闭合性（基准对象是否全在当前非 delta 集合内、链深度具体数值）、5 列非 delta 行大小正整数性质，以及传 `.pack` 路径直接校验和 `--stat-only` 汇总输出的精确行数。

```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'vp_adv_lab'
BASE.mkdir(parents=True)
ENV = {
    **os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': str(BASE / 'g.cfg'),
    'GIT_AUTHOR_NAME': 'T', 'GIT_AUTHOR_EMAIL': 't@e.com', 'GIT_COMMITTER_NAME': 'T', 'GIT_COMMITTER_EMAIL': 't@e.com',
    'GIT_AUTHOR_DATE': '2026-11-10T10:00:00+08:00', 'GIT_COMMITTER_DATE': '2026-11-10T10:00:00+08:00',
}

def git(*args):
    return subprocess.run(['git', '-c', 'user.name=T', '-c', 'user.email=t@e.com', '-c', 'commit.gpgsign=false', *args],
                          cwd=str(BASE), env=ENV, capture_output=True)

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

git('init', '-q', '-b', 'main')
lines_base = [f'stable line {j:04d} with fixed content payload abcdefghijklmnop\n' for j in range(600)]
for i in range(1, 6):
    cur = list(lines_base)
    cur[i * 50] = f'CHANGED in version {i}\n'
    (BASE / 'data.txt').write_text(''.join(cur), encoding='utf-8', newline='\n')
    git('add', 'data.txt')
    git('commit', '-q', '-m', f'commit {i}')
git('repack', '-adf', '--depth=10', '--window=10')

pdir = BASE / '.git' / 'objects' / 'pack'
idx = sorted(pdir.glob('*.idx'))[0]
pack = sorted(pdir.glob('*.pack'))[0]

r = git('verify-pack', '-v', str(idx))
obj_rows = [ln.split() for ln in r.stdout.decode('utf-8').splitlines() if len(ln.split()) in (5, 7) and len(ln.split()[0]) == 40]
non_delta = [f for f in obj_rows if len(f) == 5]
deltas = [f for f in obj_rows if len(f) == 7]

offsets = [int(f[4]) for f in obj_rows]
non_delta_offsets = [int(f[4]) for f in non_delta]
out('object_rows_and_non_delta_offsets_sorted_strictly_increasing_bool',
    offsets == sorted(set(offsets)) and non_delta_offsets == sorted(set(non_delta_offsets)))

out('all_7field_delta_rows_are_blob_type_chain_1_with_base_oid_present_in_non_delta_set_bool',
    len(deltas) == 4 and {f[1] for f in deltas} == {'blob'}
    and all(f[5] == '1' for f in deltas)
    and all(f[6] in {nf[0] for nf in non_delta} for f in deltas))

out('all_5field_non_delta_rows_have_positive_raw_and_compressed_sizes_and_40hex_oid_bool',
    all(int(f[2]) > 0 and int(f[3]) > 0 and len(f[0]) == 40 for f in non_delta))

r_pack = git('verify-pack', '-v', str(pack))
r_pack_rows = [ln for ln in r_pack.stdout.decode('utf-8').splitlines() if len(ln.split()) in (5, 7)]
out('passing_pack_file_path_directly_works_and_lists_same_object_count_bool',
    r_pack.returncode == 0 and len(r_pack_rows) == len(obj_rows) == 15)

r_st = git('verify-pack', '--stat-only', str(idx))
st_lines = r_st.stdout.decode('utf-8').splitlines()
st_obj_rows = [ln for ln in st_lines if len(ln.split()) in (5, 7) and len(ln.split()[0]) == 40]
out('stat_only_outputs_exactly_2_summary_lines_and_zero_object_rows_bool',
    r_st.returncode == 0 and len(st_lines) == 2 and len(st_obj_rows) == 0)

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
object_rows_and_non_delta_offsets_sorted_strictly_increasing_bool=true
all_7field_delta_rows_are_blob_type_chain_1_with_base_oid_present_in_non_delta_set_bool=true
all_5field_non_delta_rows_have_positive_raw_and_compressed_sizes_and_40hex_oid_bool=true
passing_pack_file_path_directly_works_and_lists_same_object_count_bool=true
stat_only_outputs_exactly_2_summary_lines_and_zero_object_rows_bool=true
```

前四行对象行内部性质全部精确成立：`object_rows_and_non_delta_offsets_sorted_strictly_increasing_bool=true` 验证全部 15 个对象行的第 5 字段（包内字节偏移量，0-based 字段下标 4 的 `int` 值）列表**严格单调递增且无重复**（与按包内物理偏移排序的输出一致），单拎出 11 个非 delta 行的偏移量同样严格递增；`all_7field_delta_rows_are_blob_type_chain_1_with_base_oid_present_in_non_delta_set_bool=true` 确认 4 行 7 列 delta 对象的类型字段全部为 `'blob'`、第 6 字段链深度字符串全部等于 `'1'`、第 7 字段给出的基准对象 SHA 全部能在当前 11 个非 delta 对象的 SHA 集合里找到——也就是说这些 delta 直接指向非 delta 基准对象（链长为 1），结构完全闭合可解。

`all_5field_non_delta_rows_have_positive_raw_and_compressed_sizes_and_40hex_oid_bool=true` 验证 11 行非 delta 行的原始大小（第 3 字段）和压缩后大小（第 4 字段）全部为正整数（`> 0`）且 OID 均为 40 字符长度。后两行验证命令行输入方式：`passing_pack_file_path_directly_works_and_lists_same_object_count_bool=true` 把 `*.pack` 文件路径直接传给 `verify-pack -v`（不传 `.idx`），实测返回码 `0` 且解析出的对象行数同为 `15`（Git 自动替换扩展名定位同名索引文件）；`stat_only_outputs_exactly_2_summary_lines_and_zero_object_rows_bool=true` 确认加 `--stat-only` 时输出精简到恰好 **2 行**、对象明细行数为 **0**——只想收集包内非 delta 数和链长分布统计而无需全量对象列表时加这个参数最干净。

## 注意事项与适用边界

- `git verify-pack` 不带 `-v` 检查健康包时完全静默（stdout/stderr 均空、退出码 0）——脚本判断健康看退出码，不要 grep 文本输出里的 `ok`；要读报告必须加 `-v`。
- `-v` 解析对象行按「首字段 40 位 hex + 类型字段合法 + 字段数 5 或 7」过滤，别硬切末尾固定几行（摘要行数量随 delta 统计变化）；delta 行第 6 列是链深度、第 7 列才是基准对象 SHA。
- `verify-pack` 检查的是单个 pack 包内部完整性与可解压性，不替代 `git fsck --full` 的全仓库引用与松散对象检查；损坏演练务必只在临时副本上做（注意 Git 包文件只读权限）。
- `verify-pack` 参数既支持 `.idx` 也支持直接传 `.pack` 路径；只想看统计不要对象明细时加 `--stat-only`（本机实测 2 行输出、0 对象行）。

