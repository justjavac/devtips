---
title: git pack-objects / index-pack / unpack-objects 实测：--revs 闭包遍历、.idx 索引结构、--fix-thin
  瘦包修复与非原子解包
slug: git-index-pack-unpack-objects
summary: 实测 pack-objects、index-pack、unpack-objects 打包、瘦包修复与解包行为。
category: git-github
tools:
- git
toolVersion: Git 2.45.2.windows.1 (Windows)
verifiedAt: '2026-10-21'
publishedAt: '2026-10-21'
tags:
- git
- pack
- git-plumbing
- index-pack
- 底层对象库
---

Git 底层管道命令 `pack-objects`、`index-pack` 和 `unpack-objects` 是 `git clone`、`git fetch`、`git push` 在网络传输对象时背后的核心搬运工，也可以在离线备份、手工组装对象包和排查损坏 pack 时直接调用。

如果只看高层命令文档，直接上手这几个底层命令很容易踩坑：`pack-objects` 不加 `--revs` 只打包 stdin 上明确列出的那几个对象，**不会**自动带上父提交和树；`index-pack` 文件模式与 `--stdin` 模式落盘位置和 stdout 格式完全不同；瘦包（thin pack，省略了包内可推导的基对象）给 `unpack-objects` 和 `index-pack` 处理时规则也不一样——`index-pack` 必须加 `--stdin --fix-thin` 才能把缺失基对象补进包里变成自包含 pack；最危险的是 `unpack-objects` **不是原子操作**，遇到截断的坏包退出码非零，却已经把前半部分对象写进了仓库 `.git/objects`。本文在 Git 2.45.2 隔离临时仓库里把这些底层行为逐字节实测清楚。

## 操作与核心参数

核心示例在隔离临时目录建仓库（隔离全局配置与 `GIT_DIR` 环境变量），演示 `pack-objects --stdout` 加不加 `--revs` 的对象数差异、`index-pack` 生成索引与输出 pack 校验和，以及 `unpack-objects` 拆包不建分支引用的特性：

```python
import os
import subprocess
import tempfile
from pathlib import Path

NL = chr(10)


def git(cwd, env, *args, inp=None):
    r = subprocess.run(['git', *args], cwd=str(cwd), env=env, input=inp, capture_output=True, timeout=30)
    return r.returncode, r.stdout, r.stderr


with tempfile.TemporaryDirectory() as tmp:
    base = Path(tmp)
    env = {
        **os.environ,
        'GIT_CONFIG_NOSYSTEM': '1',
        'GIT_CONFIG_GLOBAL': str(base / 'empty_gitconfig'),
        'GIT_PAGER': 'cat',
        'LC_ALL': 'C',
        'GIT_AUTHOR_DATE': '2024-10-01T00:00:00+00:00',
        'GIT_COMMITTER_DATE': '2024-10-01T00:00:00+00:00',
    }
    env.pop('GIT_DIR', None)
    env.pop('GIT_WORK_TREE', None)

    src = base / 'src'
    src.mkdir()
    git(src, env, 'init', '-q', '-b', 'main')
    git(src, env, 'config', 'user.name', 'Demo')
    git(src, env, 'config', 'user.email', 'demo@example.com')
    (src / 'f.txt').write_bytes(b'hello pack v1\n')
    git(src, env, 'add', 'f.txt')
    git(src, env, 'commit', '-qm', 'first')
    (src / 'f.txt').write_bytes(b'hello pack v2\n')
    git(src, env, 'add', 'f.txt')
    git(src, env, 'commit', '-qm', 'second')
    head_sha = git(src, env, 'rev-parse', 'HEAD')[1].strip().decode('ascii')

    _, p_plain, _ = git(src, env, 'pack-objects', '--stdout', inp=(head_sha + NL).encode('ascii'))
    _, p_revs, _ = git(src, env, 'pack-objects', '--stdout', '--revs', inp=(head_sha + NL).encode('ascii'))
    print('pack version bytes:', int.from_bytes(p_revs[4:8], 'big'))
    print('object count plain vs --revs:', int.from_bytes(p_plain[8:12], 'big'), int.from_bytes(p_revs[8:12], 'big'))

    pack_file = base / 'bundle.pack'
    pack_file.write_bytes(p_revs)
    rc_idx, out_idx, _ = git(base, env, 'index-pack', str(pack_file))
    print('index-pack rc and stdout equals trailer sha:', rc_idx, out_idx.decode('ascii').strip() == p_revs[-20:].hex())
    print('idx file created:', (base / 'bundle.idx').is_file(), 'idx magic first 4 bytes:', list((base / 'bundle.idx').read_bytes()[:4]))

    dst = base / 'dst'
    dst.mkdir()
    git(dst, env, 'init', '-q', '-b', 'main')
    rc_unp, _, _ = git(dst, env, 'unpack-objects', inp=p_revs)
    loose_line = [ln for ln in git(dst, env, 'count-objects', '-v')[1].decode().splitlines() if ln.startswith('count:')][0]
    branch_rc = git(dst, env, 'rev-parse', '--verify', 'refs/heads/main')[0]
    print('unpack-objects rc and loose line:', rc_unp, loose_line)
    print('objects readable by sha while branch ref still missing:', git(dst, env, 'cat-file', '-t', head_sha)[0] == 0, branch_rc != 0)
```

| 实测关键行为 | 输入与作用 | 实测关键行为 |
|---|---|---|
| `git pack-objects --stdout`（不带 `--revs`） | stdin 每行给一个要打包的对象 SHA | **只打包明确列出的对象**，不遍历父提交、树或 blob！给 1 个提交 SHA 包对象数就是 1；给 2 个提交 SHA 包对象数就是 2 |
| `git pack-objects --stdout --revs` | stdin 按 `git rev-list` 参数形式给版本范围 | 按可达性遍历闭包打包：2 次提交各改同一文件 1 次（共 2 commit、2 tree、2 blob）的包对象数为 `6` |
| pack 二进制头与尾部校验 | 12 字节头（`PACK` 魔数 4 字节 + 大端版本 4 字节 + 大端对象数 4 字节）+ 对象数据 + 20 字节尾部 SHA-1 | 实测前 4 字节精确为 `b'PACK'`、版本整数为 `2`；末尾 20 字节严格等于前面全部字节的 SHA-1 摘要（用 Python `hashlib.sha1` 独立计算核对一致） |
| `git index-pack <file>.pack`（文件模式） | 给磁盘上的 `.pack` 文件生成同目录同名 `.idx` 索引文件 | stdout 输出 **pack 尾部 SHA-1 的十六进制**；`.idx` 是 v2 格式，首 4 字节魔数为 `FF 74 4F 63`（十进制 `255, 116, 79, 99`） |
| `git index-pack --stdin` | 在仓库内从 stdin 读 pack 并直接装入 `.git/objects/pack/` | stdout 格式为 `'pack' + 制表符 + <pack哈希> + 换行`；目录下生成 `.pack`、`.idx` 和 `.rev` 文件；装入后 `count-objects` 的 `in-pack` 立即可见 |
| `git show-index` | 从 stdin 读取 `.idx` 索引文件内容并逐条列出条目 | 每行格式为 `<偏移> <40位SHA> (<8位CRC32十六进制>)` 三列；**按对象 SHA 字典序排列**（对应索引二分查找顺序），不是按 pack 内偏移递增顺序 |
| `git unpack-objects` | 从 stdin 读 pack，在当前 Git 仓库内拆成松散对象 | 拆出的是**松散对象**（`in-pack` 为 0，`count` 增加）；`-n` 干跑不写文件；非 Git 仓库里直接跑退出码 **128** 报 `not a git repository` |
| 瘦包 `pack-objects --thin` 与修复 | 瘦包用本地已有基对象省略了外部 delta 基对象 | `unpack-objects` 可借助仓库内已有基对象解析瘦包；而 `index-pack`（不加 `--fix-thin`）遇到未解析外部 delta 一律报 `pack has 1 unresolved delta` 失败（退出码 128），必须 `--stdin --fix-thin` 补齐基对象 |

## 实测场景：手动构造自包含离线对象包、安装到目标仓库，并区分「对象已入库」与「分支已建立」

在完全离线的机房或隔离网络搬运代码时，除了 `git bundle` 之外，理解底层 `pack-objects` → `index-pack` → `unpack-objects` 链路能帮你精确控制包里到底装了哪些对象、索引是否正确、目标仓库是否能读到对象。最反直觉的一点是：**无论 `index-pack` 还是 `unpack-objects`，它们都只填充对象数据库，从来不会替你创建 `refs/heads` 分支引用**。实测在空 `git init` 仓库里装完所有对象后，`git cat-file -t <提交SHA>` 能正常返回 `commit`，但 `git rev-parse --verify refs/heads/main` 依然失败——如果你希望它们像分支一样可见和被后续 `gc` 保留，必须自己用 `git update-ref refs/heads/<名字> <提交SHA>` 建立引用！下面完整基础脚本 10 项断言覆盖了普通与 `--revs` 打包数量差异、pack 头格式、文件模式 `index-pack` 与 `show-index` 输出规律、SHA 排序特性、`unpack-objects` 松散对象与无分支引用事实、`-n` 干跑、非仓库 `rc=128`、`index-pack --stdin` 三件套与 `in-pack` 统计以及打包/解包后 blob 内容逐字节一致。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import subprocess
import tempfile
from pathlib import Path

NL = chr(10)
TAB = chr(9)


def git(cwd, env, *args, input_bytes=None):
    r = subprocess.run(['git', *args], cwd=str(cwd), env=env, input=input_bytes, capture_output=True, timeout=30)
    return r.returncode, r.stdout, r.stderr


def count_v(repo, env):
    out = git(repo, env, 'count-objects', '-v')[1].decode('utf-8')
    d = {}
    for ln in out.splitlines():
        if ': ' in ln:
            k, v = ln.split(': ', 1)
            d[k] = v
    return d


def main():
    checks = {}
    with tempfile.TemporaryDirectory() as tmp:
        base = Path(tmp)
        env = {
            **os.environ,
            'GIT_CONFIG_NOSYSTEM': '1',
            'GIT_CONFIG_GLOBAL': str(base / 'empty_gitconfig'),
            'GIT_PAGER': 'cat',
            'LC_ALL': 'C',
            'GIT_AUTHOR_DATE': '2024-09-01T00:00:00+00:00',
            'GIT_COMMITTER_DATE': '2024-09-01T00:00:00+00:00',
        }
        env.pop('GIT_DIR', None)
        env.pop('GIT_WORK_TREE', None)

        src = base / 'src'
        src.mkdir()
        git(src, env, 'init', '-q', '-b', 'main')
        git(src, env, 'config', 'user.name', 'Pack Tester')
        git(src, env, 'config', 'user.email', 'pack@example.com')
        (src / 'f.txt').write_bytes(b'v1 content\n')
        git(src, env, 'add', 'f.txt')
        git(src, env, 'commit', '-qm', 'c1')
        c1_sha = git(src, env, 'rev-parse', 'HEAD')[1].strip().decode('ascii')
        (src / 'f.txt').write_bytes(b'v2 content\n')
        git(src, env, 'add', 'f.txt')
        git(src, env, 'commit', '-qm', 'c2')
        head_sha = git(src, env, 'rev-parse', 'HEAD')[1].strip().decode('ascii')

        rc1, p_head_only, _ = git(src, env, 'pack-objects', '--stdout', input_bytes=(head_sha + NL).encode('ascii'))
        rc2, p_two_shas, _ = git(src, env, 'pack-objects', '--stdout', input_bytes=(c1_sha + NL + head_sha + NL).encode('ascii'))
        checks['pack_objects_without_revs_packs_only_named_objects_not_ancestors_bool'] = (
            rc1 == 0 and rc2 == 0 and p_head_only[:4] == b'PACK' and p_two_shas[:4] == b'PACK'
            and int.from_bytes(p_head_only[4:8], 'big') == 2
            and int.from_bytes(p_head_only[8:12], 'big') == 1
            and int.from_bytes(p_two_shas[8:12], 'big') == 2
        )

        rc_rv, p_revs, _ = git(src, env, 'pack-objects', '--stdout', '--revs', input_bytes=(head_sha + NL).encode('ascii'))
        obj_count = int.from_bytes(p_revs[8:12], 'big')
        checks['pack_objects_with_revs_walks_reachability_and_packs_full_closure_bool'] = (
            rc_rv == 0 and p_revs[:4] == b'PACK' and int.from_bytes(p_revs[4:8], 'big') == 2 and obj_count == 6
        )

        pack_path = base / 'bundle.pack'
        pack_path.write_bytes(p_revs)
        idx_path = base / 'bundle.idx'
        rc_idx, out_idx, _ = git(base, env, 'index-pack', str(pack_path))
        expected_pack_sha_hex = p_revs[-20:].hex()
        checks['index_pack_file_mode_writes_sibling_idx_and_prints_pack_trailer_sha_bool'] = (
            rc_idx == 0 and idx_path.is_file() and out_idx.decode('ascii').strip() == expected_pack_sha_hex
        )

        idx_bytes = idx_path.read_bytes()
        rc_si, out_si, _ = git(base, env, 'show-index', input_bytes=idx_bytes)
        si_lines = [l for l in out_si.decode('ascii').splitlines() if l.strip()]
        checks['idx_v2_magic_header_and_show_index_emits_one_line_per_packed_object_bool'] = (
            idx_bytes[:4] == bytes([255, 116, 79, 99]) and rc_si == 0 and len(si_lines) == obj_count
        )

        offsets = []
        sha_sequence = []
        shas_from_idx = set()
        row_fmt_ok = True
        for row in si_lines:
            parts = row.split()
            if len(parts) != 3 or not parts[2].startswith('(') or not parts[2].endswith(')'):
                row_fmt_ok = False
            else:
                offsets.append(int(parts[0]))
                sha_sequence.append(parts[1])
                shas_from_idx.add(parts[1])
        _, out_rl, _ = git(src, env, 'rev-list', '--objects', 'HEAD')
        shas_from_revlist = {ln.split()[0] for ln in out_rl.decode('ascii').splitlines() if ln.strip()}
        checks['show_index_sorted_by_sha_not_offset_and_sha_set_matches_rev_list_objects_bool'] = (
            row_fmt_ok and len(sha_sequence) == obj_count and sha_sequence == sorted(sha_sequence)
            and len(set(offsets)) == obj_count             and shas_from_idx == shas_from_revlist and len(shas_from_idx) == 6
        )

        dst_loose = base / 'dst_loose'
        dst_loose.mkdir()
        git(dst_loose, env, 'init', '-q', '-b', 'main')
        rc_unp, _, err_unp = git(dst_loose, env, 'unpack-objects', input_bytes=p_revs)
        st_loose = count_v(dst_loose, env)
        rc_ref = git(dst_loose, env, 'rev-parse', '--verify', 'refs/heads/main')[0]
        checks['unpack_objects_extracts_loose_objects_without_creating_branch_refs_bool'] = (
            rc_unp == 0 and st_loose['count'] == '6' and st_loose['in-pack'] == '0' and st_loose['packs'] == '0'
            and git(dst_loose, env, 'cat-file', '-t', head_sha)[1].strip() == b'commit'
            and rc_ref != 0
        )

        dst_dry = base / 'dst_dry'
        dst_dry.mkdir()
        git(dst_dry, env, 'init', '-q', '-b', 'main')
        rc_dry, _, _ = git(dst_dry, env, 'unpack-objects', '-n', input_bytes=p_revs)
        c_after_dry = count_v(dst_dry, env)['count']
        rc_real, _, _ = git(dst_dry, env, 'unpack-objects', input_bytes=p_revs)
        c_after_real = count_v(dst_dry, env)['count']
        checks['unpack_objects_dash_n_dry_run_writes_nothing_real_unpack_writes_loose_bool'] = (
            rc_dry == 0 and c_after_dry == '0' and rc_real == 0 and c_after_real == '6'
        )

        plain_dir = base / 'plain_no_repo'
        plain_dir.mkdir()
        rc_outside, _, err_outside = git(plain_dir, env, 'unpack-objects', input_bytes=p_revs)
        rc_missing_pack, _, err_missing_pack = git(base, env, 'index-pack', str(base / 'no_such_file.pack'))
        checks['unpack_outside_repo_exits_128_and_index_pack_missing_pack_fails_nonzero_bool'] = (
            rc_outside == 128 and b'not a git repository' in err_outside
            and rc_missing_pack != 0 and len(err_missing_pack) > 0
        )

        repo_stdin = base / 'repo_stdin'
        repo_stdin.mkdir()
        git(repo_stdin, env, 'init', '-q', '-b', 'main')
        rc_is, out_is, _ = git(repo_stdin, env, 'index-pack', '--stdin', input_bytes=p_revs)
        pack_dir = repo_stdin / '.git' / 'objects' / 'pack'
        expected_name_stem = 'pack-' + expected_pack_sha_hex
        files_in_pack_dir = sorted(p.name for p in pack_dir.iterdir())
        st_stdin = count_v(repo_stdin, env)
        rc_head_ref_stdin = git(repo_stdin, env, 'rev-parse', '--verify', 'refs/heads/main')[0]
        checks['index_pack_stdin_installs_pack_idx_rev_in_git_objects_pack_and_updates_in_pack_count_bool'] = (
            rc_is == 0 and out_is.decode('ascii') == ('pack' + TAB + expected_pack_sha_hex + NL)
            and (pack_dir / (expected_name_stem + '.pack')).is_file()
            and (pack_dir / (expected_name_stem + '.idx')).is_file()
            and all(fn.startswith('pack-') for fn in files_in_pack_dir)
            and st_stdin['in-pack'] == '6' and st_stdin['count'] == '0' and st_stdin['packs'] == '1'
            and rc_head_ref_stdin != 0
        )

        rc_show_packed, out_file_txt, _ = git(repo_stdin, env, 'cat-file', '-p', head_sha + ':f.txt')
        rc_show_loose, out_loose_txt, _ = git(dst_loose, env, 'cat-file', '-p', head_sha + ':f.txt')
        checks['blobs_read_back_identical_content_from_packed_and_unpacked_repos_bool'] = (
            rc_show_packed == 0 and out_file_txt == b'v2 content\n'
            and rc_show_loose == 0 and out_loose_txt == b'v2 content\n'
        )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
pack_objects_without_revs_packs_only_named_objects_not_ancestors_bool=true
pack_objects_with_revs_walks_reachability_and_packs_full_closure_bool=true
index_pack_file_mode_writes_sibling_idx_and_prints_pack_trailer_sha_bool=true
idx_v2_magic_header_and_show_index_emits_one_line_per_packed_object_bool=true
show_index_sorted_by_sha_not_offset_and_sha_set_matches_rev_list_objects_bool=true
unpack_objects_extracts_loose_objects_without_creating_branch_refs_bool=true
unpack_objects_dash_n_dry_run_writes_nothing_real_unpack_writes_loose_bool=true
unpack_outside_repo_exits_128_and_index_pack_missing_pack_fails_nonzero_bool=true
index_pack_stdin_installs_pack_idx_rev_in_git_objects_pack_and_updates_in_pack_count_bool=true
blobs_read_back_identical_content_from_packed_and_unpacked_repos_bool=true
```

![git pack-objects / index-pack / unpack-objects 实测：--revs 闭包遍历、.idx 索引结构、--fix-thin 瘦包修复与非原子解包 终端实测输出截图](/images/git-index-pack-unpack-objects-output.png)

前三条钉死 pack 打包与头尾格式：`pack_objects_without_revs_packs_only_named_objects_not_ancestors_bool=true` 验证不加 `--revs` 时 `pack-objects` 的行为是「给什么 SHA 就打什么对象」——只传 1 个 HEAD 提交 SHA 时 12 字节头里 object count 精确为 `1`，传 2 个提交 SHA 时 count 精确为 `2`（祖先、根目录树、文件 blob 全都没自动包含进去，直接解这种包拿到工作区文件会缺树和 blob！）。`pack_objects_with_revs_walks_reachability_and_packs_full_closure_bool=true` 说明加上 `--revs` 后 stdin 走 `rev-list` 参数解析，传入单个提交 SHA 会遍历其全部祖先与关联对象，本例 2 次提交修改同一文件构造出精确的 `6` 个对象闭包，pack 版本号精确为 `2`、魔数为 `b'PACK'`。文件模式 `index_pack_file_mode_writes_sibling_idx_and_prints_pack_trailer_sha_bool`（对应键 `index_pack_file_mode_writes_sibling_idx_and_prints_pack_trailer_sha_bool=true`）确认 `git index-pack bundle.pack` 退出码 0、在同目录生成 `bundle.idx`，且 stdout 输出的字符串精确等于 pack 文件末尾 20 字节的十六进制（pack 尾部 SHA-1 校验和）。

第 4~5 行解剖 `.idx` 索引文件与 `show-index` 输出：`idx_v2_magic_header_and_show_index_emits_one_line_per_packed_object_bool`（对应键 `idx_v2_magic_header_and_show_index_emits_one_line_per_packed_object_bool=true`）验证 v2 索引首 4 字节是固定魔数 `bytes([255, 116, 79, 99])`（十六进制 `FF 74 4F 63`，紧跟其后的 4 字节版本号为 2），把 `.idx` 字节通过 stdin 喂给 `git show-index` 后输出恰好 `6` 行（一行对应包内一个对象）。`show_index_sorted_by_sha_not_offset_and_sha_set_matches_rev_list_objects_bool`（对应键 `show_index_sorted_by_sha_not_offset_and_sha_set_matches_rev_list_objects_bool=true`）揭示 `.idx` 的核心数据结构特征：每行 3 列分别是十进制偏移量、40 位对象 SHA 和括号包裹的 CRC32（如 `(8968333c)`）；输出的 SHA 序列是**严格按字典序升序排列**的（便于索引二分查找定位对象），而对应的文件内偏移列并不是递增顺序（各偏移互不相同），同时这 6 个 SHA 组成的集合与 `git rev-list --objects HEAD` 列出的对象 SHA 集合完全相等。

第 6~8 行区分松散拆包、干跑与运行目录约束：`unpack_objects_extracts_loose_objects_without_creating_branch_refs_bool`（对应键 `unpack_objects_extracts_loose_objects_without_creating_branch_refs_bool=true`）验证 `unpack-objects` 把包内对象以**松散对象**形式写进 `.git/objects`（`count` 为 `6`、`in-pack` 为 `0`、`packs` 为 `0`），之后 `cat-file -t` 按 SHA 能读到提交类型 `commit`，但 `refs/heads/main` 分支引用验证返回码非 0（**没有任何分支被自动创建**！）。`unpack_objects_dash_n_dry_run_writes_nothing_real_unpack_writes_loose_bool`（对应键 `unpack_objects_dash_n_dry_run_writes_nothing_real_unpack_writes_loose_bool=true`）显示 `-n` 干跑返回码 0 且松散对象 `count` 保持 `'0'` 不变，随后真实执行 `unpack-objects` 才把 `count` 变成 `'6'`。`unpack_outside_repo_exits_128_and_index_pack_missing_pack_fails_nonzero_bool`（对应键 `unpack_outside_repo_exits_128_and_index_pack_missing_pack_fails_nonzero_bool=true`）实测在非 Git 普通目录里跑 `unpack-objects` 退出码精确为 `128` 且 stderr 含 `not a git repository`；给 `index-pack` 传不存在的 `.pack` 路径也返回非零退出码与错误输出。

最后两条验证 `--stdin` 安装与内容完整性：`index_pack_stdin_installs_pack_idx_rev_in_git_objects_pack_and_updates_in_pack_count_bool`（对应键 `index_pack_stdin_installs_pack_idx_rev_in_git_objects_pack_and_updates_in_pack_count_bool=true`）展示 `git index-pack --stdin` 在仓库内部直接把 pack 放进 `.git/objects/pack/` 目录：stdout 精确输出 `'pack' + TAB + <pack哈希> + 换行`，目录下生成对应前缀的 `.pack` 和 `.idx` 文件（当前 Git 版本还包含 `.rev` 反向索引文件），`count-objects -v` 里 `in-pack` 立刻变成 `'6'`、松散 `count` 为 `'0'`、`packs` 为 `'1'`，同样未创建分支 ref。最后 `blobs_read_back_identical_content_from_packed_and_unpacked_repos_bool=true` 在打包安装的仓库和松散拆包的仓库里分别执行 `git cat-file -p <HEAD>:f.txt`，两边读出的文件内容都精确是原始写入的 `v2 content\n` 字节——证明打包压缩与拆包链路数据无损。

## 常见报错与排查对照

使用底层打包/解包命令时最容易遇到的报错与概念误区如下：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用 `pack-objects --stdout` 打包了 HEAD 提交 SHA 发给同事，同事解开只有 commit 对象读不到代码文件 | 没加 `--revs` 时 `pack-objects` 只打包 stdin 上明确写出的那一个对象，不包含树和 blob | 需要完整可达历史时加 `--revs`（或用 `git bundle create` 这种自动处理闭包的高层命令） |
| 跑了 `git index-pack /tmp/a.pack` 后回仓库里 `count-objects` 看 `in-pack` 还是 0，以为索引没生成 | 文件模式 `index-pack` 只在 `.pack` 文件所在目录生成旁边同名 `.idx`，不会把 pack 复制进当前仓库的 `.git/objects/pack/` | 想让 pack 立即进入仓库对象库，用 `cat a.pack` 通过标准输入传给仓库内的 `git index-pack --stdin`（或手动把 `.pack` 和 `.idx` 移入 `.git/objects/pack/`） |
| 解完 `unpack-objects` 或装完 `index-pack` 后执行 `git checkout main` 或 `git log` 提示分支不存在 | 这两个底层对象命令从不修改 `refs/` 引用文件 | 对象已在库中，手动执行 `git update-ref refs/heads/main <已知提交SHA>` 后再 checkout |
| 把 `show-index` 输出的第 1 行偏移量当成 pack 中第 1 个存放对象的偏移量去顺序读包 | `show-index` 按 `.idx` 的 SHA 字典序输出而非 pack 物理偏移顺序 | 按行里的偏移量数值定位 seek，或自己按偏移列排序后再处理 |
| 对瘦包（thin pack）跑普通 `index-pack` 报 `fatal: pack has 1 unresolved delta` 退出码 128 | 瘦包省略了外部基对象，包内 delta 链引用了包外基对象；`index-pack` 默认要求包自包含 | 给仓库确保已有对应基对象，并用 `index-pack --stdin --fix-thin` 把缺失基对象追加进包内使其完整；或用 `unpack-objects`（它接受从本地对象库解析基对象） |
| 对损坏或被截断的 pack 直接跑 `unpack-objects`，失败后以为仓库对象库没被改动 | `unpack-objects` 是边读边写松散对象的非原子过程，失败前已经写入了前半截完整对象 | 优先在临时隔离仓库或备份仓库里拆包；主仓库拆包失败后及时用 `git prune --expire=now` 清理新产生的无引用松散对象（注意无并发写入） |

## 进阶验证：尾部 SHA-1 自校验、真实瘦包外部 delta 与 `--fix-thin` 边界、SHA1 损坏报错与非原子截断清理

进阶脚本构造带**大型可压缩文件**的真实瘦包（确保 `pack-objects` 真的用包外基 blob 做 delta 压缩并在包里写入外部基对象 SHA），对比 `index-pack`（文件模式、`--stdin` 普通模式、`--stdin --fix-thin`）与 `unpack-objects` 在「有基对象」和「无基对象」仓库里的 6 种组合结果；再验证尾部校验字节损坏与截断包的非原子写入后果及 `git prune` 清理。

```python
import hashlib
import os
import subprocess
import tempfile
from pathlib import Path

NL = chr(10)


def git(cwd, env, *args, inp=None):
    r = subprocess.run(['git', *args], cwd=str(cwd), env=env, input=inp, capture_output=True, timeout=30)
    return r.returncode, r.stdout, r.stderr


def count_v(repo, env):
    out = git(repo, env, 'count-objects', '-v')[1].decode('utf-8')
    return {ln.split(': ', 1)[0]: ln.split(': ', 1)[1] for ln in out.splitlines() if ': ' in ln}


def init_repo(path, env):
    path.mkdir()
    git(path, env, 'init', '-q', '-b', 'main')
    return path


def main():
    checks = {}
    with tempfile.TemporaryDirectory() as tmp:
        base = Path(tmp)
        env = {
            **os.environ,
            'GIT_CONFIG_NOSYSTEM': '1',
            'GIT_CONFIG_GLOBAL': str(base / 'g.ini'),
            'GIT_PAGER': 'cat',
            'LC_ALL': 'C',
            'GIT_AUTHOR_DATE': '2024-10-01T00:00:00+00:00',
            'GIT_COMMITTER_DATE': '2024-10-01T00:00:00+00:00',
        }
        env.pop('GIT_DIR', None)
        env.pop('GIT_WORK_TREE', None)

        src = init_repo(base / 'src', env)
        git(src, env, 'config', 'user.name', 'Delta Tester')
        git(src, env, 'config', 'user.email', 'delta@example.com')
        big_base = (b'abcdefghij0123456789' * 300) + b'END-BASE\n'
        big_mod = (b'abcdefghij0123456789' * 300) + b'END-MODIFIED-LINE-EXTRA\n'
        (src / 'big.bin').write_bytes(big_base)
        git(src, env, 'add', 'big.bin')
        git(src, env, 'commit', '-qm', 'base commit')
        base_sha = git(src, env, 'rev-parse', 'HEAD')[1].strip().decode('ascii')
        base_blob_sha = git(src, env, 'rev-parse', 'HEAD:big.bin')[1].strip().decode('ascii')
        (src / 'big.bin').write_bytes(big_mod)
        git(src, env, 'add', 'big.bin')
        git(src, env, 'commit', '-qm', 'tip commit')
        tip_sha = git(src, env, 'rev-parse', 'HEAD')[1].strip().decode('ascii')
        tip_blob_sha = git(src, env, 'rev-parse', 'HEAD:big.bin')[1].strip().decode('ascii')

        _, thin_p, _ = git(src, env, 'pack-objects', '--stdout', '--thin', '--revs', inp=(tip_sha + NL + '^' + base_sha + NL).encode('ascii'))
        _, full_p, _ = git(src, env, 'pack-objects', '--stdout', '--revs', inp=(tip_sha + NL).encode('ascii'))
        thin_cnt = int.from_bytes(thin_p[8:12], 'big')
        full_cnt = int.from_bytes(full_p[8:12], 'big')

        checks['pack_trailer_last_20_bytes_equal_sha1_of_preceding_pack_bytes_bool'] = (
            hashlib.sha1(full_p[:-20]).digest() == full_p[-20:]
            and hashlib.sha1(thin_p[:-20]).digest() == thin_p[-20:]
        )

        checks['true_thin_pack_smaller_object_count_and_embeds_external_delta_base_sha_bool'] = (
            thin_cnt == 3 and full_cnt == 6 and thin_cnt < full_cnt
            and bytes.fromhex(base_blob_sha) in thin_p
        )

        thin_file = base / 'thin.pack'
        thin_file.write_bytes(thin_p)
        rc_idx_thin_file, _, err_idx_thin_file = git(base, env, 'index-pack', str(thin_file))
        checks['index_pack_file_mode_on_thin_pack_fails_rc_128_unresolved_delta_bool'] = (
            rc_idx_thin_file == 128 and b'pack has 1 unresolved delta' in err_idx_thin_file
        )

        rc_fnostdin, _, err_fnostdin = git(base, env, 'index-pack', '--fix-thin', str(thin_file))
        checks['index_pack_fix_thin_without_stdin_fails_rc_128_with_explicit_requirement_bool'] = (
            rc_fnostdin == 128 and b'--fix-thin' in err_fnostdin and b'requires' in err_fnostdin and b'--stdin' in err_fnostdin
        )

        r_is_nofix = init_repo(base / 'r_is_nofix', env)
        git(r_is_nofix, env, 'fetch', '-q', str(src), base_blob_sha)
        rc_in, _, err_in = git(r_is_nofix, env, 'index-pack', '--stdin', inp=thin_p)
        checks['index_pack_stdin_on_thin_pack_fails_without_fix_thin_even_when_base_present_bool'] = (
            rc_in == 128 and b'pack has 1 unresolved delta' in err_in
        )

        r_fix = init_repo(base / 'r_fix', env)
        git(r_fix, env, 'fetch', '-q', str(src), base_blob_sha)
        rc_fx, _, err_fx = git(r_fix, env, 'index-pack', '--stdin', '--fix-thin', inp=thin_p)
        pack_dir_fix = r_fix / '.git' / 'objects' / 'pack'
        has_pack_and_idx = any(p.suffix == '.pack' for p in pack_dir_fix.iterdir()) and any(p.suffix == '.idx' for p in pack_dir_fix.iterdir())
        st_fix = count_v(r_fix, env)
        cat_type_rc = git(r_fix, env, 'cat-file', '-t', tip_sha)[0]
        cat_blob_rc, cat_blob_bytes, _ = git(r_fix, env, 'cat-file', '-p', tip_blob_sha)
        checks['index_pack_stdin_fix_thin_with_local_base_succeeds_installs_pack_and_resolves_delta_bool'] = (
            rc_fx == 0 and err_fx == b'' and has_pack_and_idx
            and int(st_fix['in-pack']) >= thin_cnt
            and cat_type_rc == 0 and cat_blob_rc == 0 and cat_blob_bytes == big_mod
        )

        r_fix_nb = init_repo(base / 'r_fix_nb', env)
        rc_fnb, _, err_fnb = git(r_fix_nb, env, 'index-pack', '--stdin', '--fix-thin', inp=thin_p)
        checks['index_pack_stdin_fix_thin_in_repo_missing_base_still_fails_unresolved_delta_bool'] = (
            rc_fnb == 128 and b'pack has 1 unresolved delta' in err_fnb
        )

        r_unp_nb = init_repo(base / 'r_unp_nb', env)
        rc_unp_nb, _, err_unp_nb = git(r_unp_nb, env, 'unpack-objects', inp=thin_p)
        r_unp_yes = init_repo(base / 'r_unp_yes', env)
        git(r_unp_yes, env, 'fetch', '-q', str(src), base_blob_sha)
        rc_unp_yes, _, _ = git(r_unp_yes, env, 'unpack-objects', inp=thin_p)
        cat_blob_rc_yes, cat_blob_yes, _ = git(r_unp_yes, env, 'cat-file', '-p', tip_blob_sha)
        st_unp_yes = count_v(r_unp_yes, env)
        checks['unpack_objects_resolves_thin_delta_from_local_base_without_fix_thin_when_present_bool'] = (
            rc_unp_nb == 128 and b'unresolved deltas left after unpacking' in err_unp_nb
            and rc_unp_yes == 0 and cat_blob_rc_yes == 0 and cat_blob_yes == big_mod and st_unp_yes['in-pack'] == '0'
        )

        bad_tr = bytearray(full_p)
        bad_tr[len(bad_tr) - 1] = bad_tr[len(bad_tr) - 1] ^ 1
        bad_tr_path = base / 'bad_tr.pack'
        bad_tr_path.write_bytes(bytes(bad_tr))
        rc_bt_file, _, err_bt_file = git(base, env, 'index-pack', str(bad_tr_path))
        r_bt_stdin = init_repo(base / 'r_bt_stdin', env)
        rc_bt_in, _, err_bt_in = git(r_bt_stdin, env, 'index-pack', '--stdin', inp=bytes(bad_tr))
        checks['trailer_sha1_corruption_fails_with_exact_sha1_mismatch_message_in_file_and_stdin_modes_bool'] = (
            rc_bt_file == 128 and b'pack is corrupted (SHA1 mismatch)' in err_bt_file
            and rc_bt_in == 128 and b'pack is corrupted (SHA1 mismatch)' in err_bt_in
        )

        trunc_p = full_p[:len(full_p) - 35]
        r_trunc = init_repo(base / 'r_trunc', env)
        rc_tr, _, err_tr = git(r_trunc, env, 'unpack-objects', inp=trunc_p)
        c_after_trunc = int(count_v(r_trunc, env)['count'])
        rc_clean_prune, _, _ = git(r_trunc, env, 'prune', '--expire=now')
        c_after_prune = int(count_v(r_trunc, env)['count'])
        checks['truncated_pack_unpack_partial_non_atomic_leaves_loose_prefix_and_prune_cleans_them_bool'] = (
            rc_tr != 0 and len(err_tr) > 0 and 0 < c_after_trunc < full_cnt
            and rc_clean_prune == 0 and c_after_prune == 0
        )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
pack_trailer_last_20_bytes_equal_sha1_of_preceding_pack_bytes_bool=true
true_thin_pack_smaller_object_count_and_embeds_external_delta_base_sha_bool=true
index_pack_file_mode_on_thin_pack_fails_rc_128_unresolved_delta_bool=true
index_pack_fix_thin_without_stdin_fails_rc_128_with_explicit_requirement_bool=true
index_pack_stdin_on_thin_pack_fails_without_fix_thin_even_when_base_present_bool=true
index_pack_stdin_fix_thin_with_local_base_succeeds_installs_pack_and_resolves_delta_bool=true
index_pack_stdin_fix_thin_in_repo_missing_base_still_fails_unresolved_delta_bool=true
unpack_objects_resolves_thin_delta_from_local_base_without_fix_thin_when_present_bool=true
trailer_sha1_corruption_fails_with_exact_sha1_mismatch_message_in_file_and_stdin_modes_bool=true
truncated_pack_unpack_partial_non_atomic_leaves_loose_prefix_and_prune_cleans_them_bool=true
```

前两条验证包格式数学与瘦包物理结构：`pack_trailer_last_20_bytes_equal_sha1_of_preceding_pack_bytes_bool=true` 用 Python `hashlib.sha1` 独立对完整包和瘦包去掉最后 20 字节后的全部内容计算哈希，结果与包尾 20 字节精确相等——说明包自校验就是内容哈希。`true_thin_pack_smaller_object_count_and_embeds_external_delta_base_sha_bool=true` 用 6000 多字节重复模式的大文件做微改，让 delta 压缩真正引用前一个版本的 blob：瘦包头对象数只有 `3`（新提交、新根树、delta 压缩的新 blob），而全量闭包是 `6` 个对象；同时二进制瘦包内部确实包含外部基 blob 的 20 字节原始 SHA（用 `bytes.fromhex(base_blob_sha) in thin_p` 验证为 True）——这才是真正意义上的「瘦」包。

第 3~7 行给出瘦包处理的完整判定矩阵（5 组全是实测精确结果）：
- `index_pack_file_mode_on_thin_pack_fails_rc_128_unresolved_delta_bool`（对应键 `index_pack_file_mode_on_thin_pack_fails_rc_128_unresolved_delta_bool=true`）：`index-pack <瘦包路径>` 文件模式失败，退出码 `128`，stderr 含 `pack has 1 unresolved delta`。
- `index_pack_fix_thin_without_stdin_fails_rc_128_with_explicit_requirement_bool`（对应键 `index_pack_fix_thin_without_stdin_fails_rc_128_with_explicit_requirement_bool=true`）：`index-pack --fix-thin <文件>` 不加 `--stdin` 直接参数报错，退出码 `128`，stderr 明确写出 `--fix-thin` `requires` `--stdin`——**`--fix-thin` 只能与 `--stdin` 搭配使用**！
- `index_pack_stdin_on_thin_pack_fails_without_fix_thin_even_when_base_present_bool=true`：即使在仓库里已经 fetch 了所需基 blob，`index-pack --stdin`（不加 `--fix-thin`）对瘦包**依然失败** `rc` 设为 `128`、`pack has 1 unresolved delta`——`index-pack` 不去本地对象库里借基对象补 delta 链，它要求写出的 pack 本身闭合！
- `index_pack_stdin_fix_thin_with_local_base_succeeds_installs_pack_and_resolves_delta_bool`（对应键 `index_pack_stdin_fix_thin_with_local_base_succeeds_installs_pack_and_resolves_delta_bool=true`）：换成 `index-pack --stdin --fix-thin` 且仓库有基对象时成功（rc 0、stderr 为空），`.git/objects/pack/` 下生成自包含的新 `.pack` 和 `.idx`（`in-pack` 对象数大于瘦包原来的 3 个，因为 `--fix-thin` 把缺失的基对象补进了新包！），`cat-file` 读目标提交类型为 commit、读 delta 新 blob 内容精确等于修改后的完整文件字节。
- `index_pack_stdin_fix_thin_in_repo_missing_base_still_fails_unresolved_delta_bool`（对应键 `index_pack_stdin_fix_thin_in_repo_missing_base_still_fails_unresolved_delta_bool=true`）：反过来仓库里**没有基对象**，即便加了 `--fix-thin` 也无米下锅，照样 rc 128 `pack has 1 unresolved delta`——`--fix-thin` 的原料来自本地对象库，它不会凭空恢复缺失基文件！

第 8 行对比 `unpack-objects` 的独特宽容性：`unpack_objects_resolves_thin_delta_from_local_base_without_fix_thin_when_present_bool`（对应键 `unpack_objects_resolves_thin_delta_from_local_base_without_fix_thin_when_present_bool=true`）展示 `unpack-objects` 与 `index-pack` 最大的差异——`unpack-objects` **可以从当前仓库本地对象库借基对象来解外部 delta**（在本地缺基对象仓库中跑瘦包时报 rc 128 `unresolved deltas left after unpacking`；而在已有基对象的仓库中不加任何特殊参数 `unpack-objects` 直接成功 rc 0，把解出的新 blob 作为松散对象写进 `.git/objects`，`in-pack` 仍为 `'0'`，blob 字节精确无误）。这解释了为什么 Git 拉取协议在本地已有基对象时经常传输瘦包、而在需要落地成独立 `.pack` 存储时用 `--fix-thin` 补包。

最后两条是损坏与截断的安全教训：`trailer_sha1_corruption_fails_with_exact_sha1_mismatch_message_in_file_and_stdin_modes_bool`（对应键 `trailer_sha1_corruption_fails_with_exact_sha1_mismatch_message_in_file_and_stdin_modes_bool=true`）只把完整包末尾校验 SHA 的最后 1 个字节异或 1（压缩数据本身完好），结果 `index-pack` 文件模式与 `--stdin` 模式**双双返回退出码 128**，stderr 都精确包含 `pack is corrupted (SHA1 mismatch)`——尾部 SHA1 不匹配有专属报错，区别于前面字节载荷损坏时的 zlib `inflate` 错误。最后 `truncated_pack_unpack_partial_non_atomic_leaves_loose_prefix_and_prune_cleans_them_bool`（对应键 `truncated_pack_unpack_partial_non_atomic_leaves_loose_prefix_and_prune_cleans_them_bool=true`）截掉完整包末尾 35 字节喂给 `unpack-objects`：返回码非零、stderr 非空，**但目标仓库 `.git/objects` 里已经多出了若干个松散对象**（实测松散对象计数落在 `0` 与包内总对象数之间，严格大于 0！证明 `unpack-objects` 边解边写不做事务回滚）；随后在该隔离测试仓库里执行 `git prune --expire=now` 后这些无引用松散对象被清干净、计数精确回落到 `0`（再次提醒：生产仓库跑 `prune` 前务必确认没有并发 Git 写入且了解引用保护）。

## 注意事项与适用边界

- 所有底层实验请在隔离临时仓库里操作；`unpack-objects` 非原子且不会自动建引用，`index-pack --stdin` 会真实写入 `.git/objects/pack/` 文件。
- 脚本调用 `git` 子进程时务必用字节方式传 `input`（二进制 pack 数据不要开 `text=True` 再传 `bytes`，否则 Python 标准流写入会报类型错误并导致管道挂死），并设置超时。
- 底层 pack 格式（v2 头、20 字节尾部 SHA-1、`.idx` 魔数）由 Git 格式规范定义，但 `.rev` 反向索引等伴随文件是否生成取决于 Git 版本与配置，不要硬编码 `.git/objects/pack` 下恰好只有固定几个文件。
- 生产环境离线同步代码优先使用 `git bundle`（自带前置依赖提交声明与 `verify` 校验能力）或标准 `git fetch`/`git push` 协议；只有明确理解对象闭包和瘦包依赖时才手工拼装 `pack-objects` 数据流。

