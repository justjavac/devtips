---
title: AI 代码改动爆炸半径门禁实测：git diff numstat -z 重命名/二进制/中文路径解析与四道硬防线
slug: workflow-diff-blast-radius-gate
summary: 解析 git diff numstat -z 并做路径白名单、行数预算、二进制与重命名门禁。
category: workflow
tools:
- git
toolVersion: Git 2.45.2.windows.1 (Windows)
verifiedAt: '2026-10-28'
publishedAt: '2026-10-28'
tags:
- git
- ai工作流
- 代码审查
- 安全门禁
- diff
---

在让 AI 编程代理自动改代码的工作流里，提交或合并前应该用 `git diff --numstat -z` 配合路径白名单、文件数与总行数预算、二进制拦截和重命名新旧双路径校验做一道自动「爆炸半径」门禁。

AI 代理写代码最让人不放心的不是它完全不干活，而是它「干活太积极」：你让它修一个按钮文案，它顺手「重构」了三个目录下的工具函数；你让它补一个单测，它新建了十几个脚本文件；更隐蔽的是把内部敏感目录里的文件改名移动、或者引入一个几 MB 的二进制附件。纯靠肉眼看 PR 列表很难第一时间发现这种越界改动。

要自动拦住这类行为，Git 自带的 `git diff --numstat` 是最轻量的数据源——不用解析完整 patch 文本，每行直接给出「新增行数、删除行数、文件路径」。但一旦加上 `-z`（NUL 分隔）用于稳健脚本解析，输出格式就有几个网上教程很少讲对的细节：重命名时第一个字段后的路径是空的，真正的旧路径和新路径藏在接下来的两个独立 NUL token 里；二进制文件的增删行数显示为 `-` 而不是数字；中文文件名在默认非 `-z` 模式下会被 `core.quotepath` 转成八进制转义串。此外 `git diff` **默认完全看不到未跟踪的新文件**，AI 新建的文件如果不 `add` 或补查 `ls-files` 就会整批漏网。本文用 Git 2.45.2 在临时仓库里把这些边界逐一实测清楚。

## 操作与核心参数

下面这份完整脚本实现 `parse_numstat_z`（正确处理普通记录、`added\tdeleted\t` 空路径后跟 old/new 两个 token 的重命名记录，以及 `-\t-` 二进制记录）、目录边界安全的 `path_allowed` 和返回具体拦截原因码列表的 `check_gate`，并在临时隔离仓库里跑通正反向断言。

```python
import os
import subprocess
import tempfile
from pathlib import Path


def parse_numstat_z(raw):
    if not raw:
        return []
    text = raw.decode('utf-8')
    if text.endswith('\0'):
        text = text[:-1]
    if not text:
        return []
    tokens = text.split('\0')
    entries = []
    i = 0
    while i < len(tokens):
        parts = tokens[i].split('\t')
        a_s, d_s = parts[0], parts[1]
        third = parts[2] if len(parts) > 2 else ''
        is_bin = a_s == '-' and d_s == '-'
        added = None if is_bin else int(a_s)
        deleted = None if is_bin else int(d_s)
        if third == '':
            entries.append({
                'path': tokens[i + 2], 'oldpath': tokens[i + 1],
                'added': added, 'deleted': deleted,
                'binary': is_bin, 'renamed': True,
            })
            i += 3
        else:
            entries.append({
                'path': third, 'oldpath': None,
                'added': added, 'deleted': deleted,
                'binary': is_bin, 'renamed': False,
            })
            i += 1
    return entries


def path_allowed(path, allowed):
    for item in allowed:
        norm = item.rstrip('/')
        if path == norm or path.startswith(norm + '/'):
            return True
    return False


def check_gate(entries, allowed=('src',), max_files=5, max_total_lines=200,
               allow_binary=False, allow_renames=False, mass_delete_ratio=0.0):
    reasons = []
    total_add = sum((e['added'] or 0) for e in entries)
    total_del = sum((e['deleted'] or 0) for e in entries)
    outside = any(
        (not path_allowed(e['path'], allowed))
        or (e['renamed'] and e['oldpath'] is not None and not path_allowed(e['oldpath'], allowed))
        for e in entries
    )
    if len(entries) > max_files:
        reasons.append('too_many_files')
    if outside:
        reasons.append('outside_allowlist')
    if total_add + total_del > max_total_lines:
        reasons.append('line_budget_exceeded')
    if (not allow_binary) and any(e['binary'] for e in entries):
        reasons.append('binary_change')
    if (not allow_renames) and any(e['renamed'] for e in entries):
        reasons.append('rename_change')
    if mass_delete_ratio > 0 and total_del >= 20 and total_del > total_add * mass_delete_ratio:
        reasons.append('mass_deletion')
    return (len(reasons) == 0, reasons)


def main():
    with tempfile.TemporaryDirectory(dir='D:/tmp') as td:
        repo = Path(td) / 'repo'
        repo.mkdir()
        env = {**os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': str(Path(td) / 'g.ini')}
        def git(*args):
            r = subprocess.run(['git', *args], cwd=str(repo), env=env, capture_output=True)
            assert r.returncode == 0, r.stderr.decode('utf-8', 'replace')
            return r.stdout

        git('init', '-q')
        git('config', 'core.autocrlf', 'false')
        (repo / 'src').mkdir()
        (repo / 'src' / 'a.py').write_bytes(b'x=1\ny=2\n')
        (repo / 'blob.bin').write_bytes(bytes.fromhex('00010200ff'))
        git('add', '.')
        git('-c', 'user.name=T', '-c', 'user.email=t@e.com', 'commit', '-qm', 'init')

        (repo / 'src' / 'a.py').write_bytes(b'x=1\ny=22\nz=33\n')
        es = parse_numstat_z(git('diff', '--numstat', '-z', '-M', 'HEAD'))
        assert len(es) == 1 and es[0]['path'] == 'src/a.py'
        assert check_gate(es, allowed=('src',))[0] is True

        (repo / 'blob.bin').write_bytes(bytes.fromhex('00ff00112233'))
        es_all = parse_numstat_z(git('diff', '--numstat', '-z', '-M', 'HEAD'))
        ok_b, rs_b = check_gate(es_all, allowed=('src', 'blob.bin'))
        assert ok_b is False and 'binary_change' in rs_b

    print('numstat -z parser and diff blast-radius gate checks passed')


main()
```

| 本机实测要点与坑点 | 解析或判定逻辑 | 本机实测要点与坑点 |
|---|---|---|
| `git diff --numstat -z -M HEAD` 普通记录 | token 形如 `added\tdeleted\tpath`（两个制表符分三段，以 NUL 结束） | 纯文本替换实测解析出 `added=5, deleted=3, path=src/a.py`；路径里即使有 `=` 或空格也不影响（路径在第 3 段制表符之后） |
| 重命名记录（启用 `-M` 且相似度达标） | 首个 token 是 `added\tdeleted\t`（末尾制表符后路径为空串），紧接着两个独立 token 分别是 `oldpath` 和 `newpath` | 暂存干净 `git mv` 实测输出 `0\t0\t` 后接两个路径 token；解析器必须一次消费 **3 个 token** 而非 1 个 |
| `--no-renames` 或非重命名普通 diff | 不输出重命名合并记录，把重命名拆成「旧文件删除 + 新文件新增」两条普通记录 | 实测同一次重命名加 `--no-renames` 后解析出 2 条普通记录，旧路径 `added=0, deleted=3`、新路径 `added=3, deleted=0` |
| 二进制文件（`numstat` 中的 `-`） | `added` 与 `deleted` 都是字符 `-`，没有行数统计 | 解析为 `added=None, deleted=None, binary=True`，门禁默认拦截；强转 `int("-")` 会直接抛 `ValueError` |
| `path_allowed(path, allowed)` 目录边界 | 去掉白名单项末尾 `/` 后，要求 `path == norm` 或 `path.startswith(norm + "/")` | 防止裸 `startswith("src")` 把兄弟目录 `src_evil/x.py` 误判为白名单内——实测裸 `startswith` 会误判而边界判断正确拦截 |
| `max_total_lines` 与 `mass_delete_ratio` | 总行数预算按 `sum(added + deleted)`（新增加删除合计）计算；批量删除规则要求删除数达标且超过新增数的设定倍数 | 恰好等于预算放行、超 1 行拦截；60 行文件删到只剩 1 行在比例阈值 3 下触发 `mass_deletion` 原因码 |
| 变更来源命令选择（`--cached` vs `HEAD` vs untracked） | `--cached` 只看暂存区；`HEAD` 看工作区+索引相对 HEAD 的全部 tracked 变更；两者都看不到未 `add` 的未跟踪文件 | 实测已暂存 `src/a.py` 加未暂存 `src/big.py` 时 `--cached` 只报 1 个文件；新建未跟踪文件在 `git add -N` 前完全不在 `git diff HEAD` 里 |
| 中文/非 ASCII 路径与 `core.quotepath` | 非 `-z` 默认 `core.quotepath=true` 会把非 ASCII 字节转成 `\ddd` 八进制反斜杠转义并加双引号；`-z` 自动关闭转义原样输出 UTF-8 字节 | 实测 `src/配置文件.txt` 在 `-z` 解码后精确等于原中文路径，非 `-z` 输出里只有八进制反斜杠转义而没有原始中文 UTF-8 字节 |

## 实战场景：给 AI 自动修 Bug 代理加合并前门禁，别让它「修一行顺带搬空半个仓库」

假设你的团队搭了一个自动修 issue 的 AI 代理：它接到工单后在一个分支上跑 20 分钟，改完代码、跑完测试就自动推分支开 PR。有一天 review 同事发现一个 P2 文案修改 PR 里居然夹带了 40 多个文件的变动、两个重命名目录和一个 `.exe` 二进制——代理的解释是「为了让目录结构更合理顺便整理了工程」。测试虽然绿了，但这种改动一旦合进去，后续合并冲突和回滚排查都是灾难。

要挡住这类问题，很多人第一反应是写个正则解析 `git diff --stat` 的人类可读摘要——那是最不稳的做法（长文件名会被缩略成 `...` 省略号，柱状图 `++++----` 只是比例图形根本不是准确行数）。正确数据源是机器专用的 `git diff --numstat -z`：没有省略号、没有图形缩放、路径不做 shell 引号转义。本文 `coreCode` 里的 `parse_numstat_z` 不到 35 行，但它处理了三个最容易写错的细节：第一，重命名记录第一个 token 末尾是制表符（`parts[2]` 为空串），后面紧跟两个 token 才是新旧路径，普通写法 `tok.split('\t')` 后取 `parts[2]` 会拿到空字符串路径；第二，二进制文件行数是 `'-'` 字符串，直接 `int(parts[0])` 抛 `ValueError` 让门禁脚本崩溃（门禁脚本崩溃如果被外层当「跳过检查」处理就等于开门放行，所以解析器必须先识别二进制 `-` 并交策略决定，默认拒绝）；第三，路径匹配要用目录边界而不是裸 `startswith`。

比解析细节更重要的是**先想清楚门禁观察的 Git 视图是否完整**。本机进阶实测直接演示了两个「假阴性」（门禁报告全绿但仓库其实改了东西）的漏报黑洞：

- **只查 `--cached` 漏掉未暂存改动**：代理跑了 `git add src/a.py` 之后又在 `src/big.py` 里改了一大段没 `add`，`git diff --cached` 只看见 `src/a.py`（实测集合精确为 `{'src/a.py'}`），而 `git diff HEAD` 把两个文件都列了出来（`{'src/a.py', 'src/big.py'}`）。门禁如果只看暂存区，AI 故意或无意留下的未暂存修改就能绕过审查。
- **未跟踪新文件根本不在 `git diff` 里**：AI 新建了 `src/new_untracked.py`（哪怕里面写了 500 行代码）只要没执行 `git add`，`git diff --numstat -z HEAD` 返回的字节流是**空的**（实测解析结果为 `[]`）！有两个解决办法任选或叠加：门禁里额外跑 `git ls-files --others --exclude-standard -z` 把未跟踪文件逐个计入文件数和行数预算（`ls-files` 同样支持 `-z` 和中文原样输出），或者在跑 diff 前统一 `git add -A`（或对新文件 `git add -N` intent-to-add——实测 `git add -N` 后新文件立刻出现在 `git diff HEAD` 的 numstat 里且新增行数为精确行数）。注意 `--no-renames` 与 `-M` 的选择也要明确：本文 `coreCode` 显式传 `-M` 开启重命名识别，如果你的门禁策略是「重命名一律人工审」，关掉 `allow_renames`（默认）就能把所有重命名直接拦下来转人工。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import subprocess
import tempfile
from pathlib import Path


def parse_numstat_z(raw):
    if not raw:
        return []
    text = raw.decode('utf-8')
    if text.endswith('\0'):
        text = text[:-1]
    if not text:
        return []
    tokens = text.split('\0')
    entries = []
    i = 0
    while i < len(tokens):
        parts = tokens[i].split('\t')
        a_s, d_s = parts[0], parts[1]
        third = parts[2] if len(parts) > 2 else ''
        is_bin = a_s == '-' and d_s == '-'
        added = None if is_bin else int(a_s)
        deleted = None if is_bin else int(d_s)
        if third == '':
            entries.append({
                'path': tokens[i + 2], 'oldpath': tokens[i + 1],
                'added': added, 'deleted': deleted, 'binary': is_bin, 'renamed': True,
            })
            i += 3
        else:
            entries.append({
                'path': third, 'oldpath': None,
                'added': added, 'deleted': deleted, 'binary': is_bin, 'renamed': False,
            })
            i += 1
    return entries


def path_allowed(path, allowed):
    for item in allowed:
        norm = item.rstrip('/')
        if path == norm or path.startswith(norm + '/'):
            return True
    return False


def check_gate(entries, allowed=('src',), max_files=5, max_total_lines=200, allow_binary=False, allow_renames=False):
    reasons = []
    total_lines = sum((e['added'] or 0) + (e['deleted'] or 0) for e in entries)
    outside = any(
        (not path_allowed(e['path'], allowed)) or (e['renamed'] and e['oldpath'] is not None and not path_allowed(e['oldpath'], allowed))
        for e in entries
    )
    if len(entries) > max_files:
        reasons.append('too_many_files')
    if outside:
        reasons.append('outside_allowlist')
    if total_lines > max_total_lines:
        reasons.append('line_budget_exceeded')
    if (not allow_binary) and any(e['binary'] for e in entries):
        reasons.append('binary_change')
    if (not allow_renames) and any(e['renamed'] for e in entries):
        reasons.append('rename_change')
    return (len(reasons) == 0, reasons)


def make_repo():
    td = tempfile.TemporaryDirectory(dir='D:/tmp')
    repo = Path(td.name) / 'repo'
    repo.mkdir()
    env = {**os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': str(Path(td.name) / 'g.ini'), 'GIT_PAGER': 'cat'}
    def git(*args):
        r = subprocess.run(['git', *args], cwd=str(repo), env=env, capture_output=True)
        if r.returncode != 0:
            raise RuntimeError(r.stderr.decode('utf-8', 'replace'))
        return r.stdout
    git('init', '-q')
    git('config', 'core.autocrlf', 'false')
    (repo / 'src').mkdir()
    (repo / 'lib').mkdir()
    (repo / 'assets').mkdir()
    (repo / 'src' / 'a.py').write_bytes(b'l1\nl2\nl3\nl4\n')
    (repo / 'src' / 'b.py').write_bytes(b'b1\nb2\n')
    (repo / 'lib' / 'c.py').write_bytes(b'c1\nc2\n')
    (repo / 'assets' / 'logo.bin').write_bytes(bytes.fromhex('00010261626300646566'))
    git('add', '.')
    git('-c', 'user.name=T', '-c', 'user.email=t@e.com', 'commit', '-qm', 'init')
    return td, repo, git


def diff_z(git, cached=False, extra=()):
    args = ['diff', '--numstat', '-z', '-M']
    args.extend(extra)
    args.append('--cached' if cached else 'HEAD')
    return parse_numstat_z(git(*args))


def main():
    checks = {}

    td, repo, git = make_repo()
    try:
        (repo / 'src' / 'a.py').write_bytes(b'l1\nNEW_A\nNEW_B\nNEW_C\nNEW_D\nNEW_E\n')
        es = diff_z(git)
        e0 = es[0] if len(es) == 1 else {}
        checks['numstat_z_plain_text_change_parses_exact_added_deleted_path_bool'] = (
            len(es) == 1 and e0.get('path') == 'src/a.py' and e0.get('added') == 5 and e0.get('deleted') == 3 and e0.get('renamed') is False
        )
    finally:
        td.cleanup()

    td, repo, git = make_repo()
    try:
        git('mv', 'src/a.py', 'src/renamed_a.py')
        es = diff_z(git, cached=True)
        e0 = es[0] if len(es) == 1 else {}
        checks['numstat_z_staged_rename_consumes_empty_third_and_two_path_tokens_bool'] = (
            len(es) == 1 and e0.get('renamed') is True and e0.get('oldpath') == 'src/a.py' and e0.get('path') == 'src/renamed_a.py' and e0.get('added') == 0
        )
        es_nr = diff_z(git, cached=True, extra=('--no-renames',))
        checks['numstat_z_no_renames_flag_splits_rename_into_two_normal_records_bool'] = (
            len(es_nr) == 2 and all(e['renamed'] is False for e in es_nr)
            and {e['path'] for e in es_nr} == {'src/a.py', 'src/renamed_a.py'}
        )
        ok_small, _ = check_gate(es, allowed=('src',), allow_renames=True)
        ok_def, rs_def = check_gate(es, allowed=('src',))
        checks['rename_policy_default_block_and_opt_in_allow_bool'] = (not ok_def) and ('rename_change' in rs_def) and ok_small
    finally:
        td.cleanup()

    td, repo, git = make_repo()
    try:
        (repo / 'assets' / 'logo.bin').write_bytes(bytes.fromhex('00ff00996368616e6765640062696e617279'))
        es = diff_z(git)
        e0 = es[0] if len(es) == 1 else {}
        ok_b, rs_b = check_gate(es, allowed=('assets',))
        ok_b2, rs_b2 = check_gate(es, allowed=('assets',), allow_binary=True)
        checks['binary_change_parsed_as_dash_none_counts_and_binary_flag_bool'] = (
            e0.get('binary') is True and e0.get('added') is None and e0.get('deleted') is None
        )
        checks['binary_policy_default_block_and_opt_in_allow_bool'] = (
            (not ok_b) and ('binary_change' in rs_b) and ok_b2 and rs_b2 == []
        )
    finally:
        td.cleanup()

    td, repo, git = make_repo()
    try:
        (repo / 'src_evil').mkdir()
        (repo / 'src_evil' / 'x.py').write_bytes(b'evil\n')
        git('add', '-N', 'src_evil/x.py')
        es = diff_z(git)
        ok_out, rs_out = check_gate(es, allowed=('src/',))
        checks['allowlist_directory_boundary_blocks_sibling_prefix_lookalike_bool'] = (
            path_allowed('src/sub/x.py', ('src/',)) and not path_allowed('src_evil/x.py', ('src/',))
            and 'src_evil/x.py'.startswith('src') and (not ok_out) and ('outside_allowlist' in rs_out)
        )
        git('reset', '--hard', 'HEAD')
        git('clean', '-fdq')
        (repo / 'src' / 'a.py').write_bytes(b'src changed\n')
        es2 = diff_z(git)
        ok_in, rs_in = check_gate(es2, allowed=('src',))
        checks['allowlisted_small_change_passes_gate_bool'] = ok_in and rs_in == []
        (repo / 'src' / 'b.py').write_bytes(b'b changed too\n')
        es3 = diff_z(git)
        ok_c2, _ = check_gate(es3, allowed=('src',), max_files=2)
        ok_c1, rs_c1 = check_gate(es3, allowed=('src',), max_files=1)
        checks['file_count_budget_enforced_bool'] = ok_c2 and (not ok_c1) and ('too_many_files' in rs_c1)
    finally:
        td.cleanup()

    td, repo, git = make_repo()
    try:
        (repo / 'src' / 'a.py').write_bytes(b'n1\nn2\nn3\nn4\nn5\nn6\n')
        es = diff_z(git)
        total = es[0]['added'] + es[0]['deleted']
        ok_eq, _ = check_gate(es, allowed=('src',), max_total_lines=total)
        ok_lt, rs_lt = check_gate(es, allowed=('src',), max_total_lines=max(0, total - 1))
        checks['total_line_budget_exact_boundary_bool'] = ok_eq and (not ok_lt) and ('line_budget_exceeded' in rs_lt)
    finally:
        td.cleanup()

    td, repo, git = make_repo()
    try:
        (repo / 'src' / 'a.py').write_bytes(b'tiny change\n')
        es = diff_z(git)
        checks['small_clean_allowlisted_text_diff_passes_with_empty_reasons_bool'] = check_gate(es, allowed=('src',)) == (True, [])
    finally:
        td.cleanup()

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
numstat_z_plain_text_change_parses_exact_added_deleted_path_bool=true
numstat_z_staged_rename_consumes_empty_third_and_two_path_tokens_bool=true
numstat_z_no_renames_flag_splits_rename_into_two_normal_records_bool=true
rename_policy_default_block_and_opt_in_allow_bool=true
binary_change_parsed_as_dash_none_counts_and_binary_flag_bool=true
binary_policy_default_block_and_opt_in_allow_bool=true
allowlist_directory_boundary_blocks_sibling_prefix_lookalike_bool=true
allowlisted_small_change_passes_gate_bool=true
file_count_budget_enforced_bool=true
total_line_budget_exact_boundary_bool=true
small_clean_allowlisted_text_diff_passes_with_empty_reasons_bool=true
```

![AI 代码改动爆炸半径门禁实测：git diff numstat -z 重命名/二进制/中文路径解析与四道硬防线 终端实测输出截图](/images/workflow-diff-blast-radius-gate-output.png)

基础脚本 11 行输出全部为 `true`，全部数据来自临时隔离仓库真实执行的 Git 2.45.2 `diff --numstat` 命令输出字节，仓库互不影响并在用完后自动清理。前三项验证 `-z` 三种记录形态的解析精度：`numstat_z_plain_text_change_parses_exact_added_deleted_path_bool=true` 确认普通文本修改精确解析出 `added = 5, deleted=3` 和 `src/a.py` 路径；`numstat_z_staged_rename_consumes_empty_third_and_two_path_tokens_bool=true` 确认暂存 `git mv` 的重命名被解析为 1 条 `renamed = True, oldpath='src/a.py', path='src/renamed_a.py', added=0` 的记录；`numstat_z_no_renames_flag_splits_rename_into_two_normal_records_bool=true` 验证加 `--no-renames` 后同一次变更变成旧路径与新路径 2 条普通记录。

二进制与重命名策略由接下来两组断言确认：`binary_change_parsed_as_dash_none_counts_and_binary_flag_bool=true` 显示修改二进制文件后解析出的 `added` 和 `deleted` 是 `None` 而非数字或报错；`binary_policy_default_block_and_opt_in_allow_bool=true` 与 `rename_policy_default_block_and_opt_in_allow_bool=true` 分别验证默认门禁拦截二进制和重命名并返回对应原因码（`binary_change` / `rename_change`），显式打开开关后正常放行。

白名单与预算三项用真实 diff 驱动：`allowlist_directory_boundary_blocks_sibling_prefix_lookalike_bool=true` 把 `src_evil/x.py` 通过 `git add -N` 纳入 diff，证明裸 `'src_evil/x.py'.startswith('src')` 为真但我们的边界白名单判 False 且门禁触发 `outside_allowlist`，而正常 `src/` 子目录路径放行；`allowlisted_small_change_passes_gate_bool=true` 验证白名单内小改动零拦截原因通过；`file_count_budget_enforced_bool=true` 确认改 2 个文件时 `max_files = 2` 放行、`max_files = 1` 触发 `too_many_files`。最后 `total_line_budget_exact_boundary_bool=true` 与 `small_clean_allowlisted_text_diff_passes_with_empty_reasons_bool=true` 验证总行数预算「恰好等于预算通过、减 1 拒绝」的精确边界，以及干净小改动的 `check_gate` 返回值精确等于 `(True, [])`。

## 常见报错与排查对照

编写 diff 爆炸半径门禁时的常见坑与正确做法：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 重命名文件解析出的路径变成空字符串或 next 记录错位 | `numstat -z` 重命名首 token 第三段为空，真正的两个路径在接下来的两个独立 NUL token 里 | 判断 `third == ""` 为真时连续读取 `tokens[i+1]`、`tokens[i+2]` 并把游标前进 3 步 |
| 解析 `numstat` 二进制行时报 `ValueError: invalid literal for int() with base 10: ...` | 二进制文件的新增/删除列是字符 `-`，不是整数 | 先判断两列是否同时为 `-`，是则标记 `binary=True` 并把计数置为 `None` |
| 白名单只允许改 `src`，结果 `src_evil` 目录也被放行 | 直接写 `path.startswith("src")` 没有带目录分隔符边界 | 统一去掉白名单末尾 `/` 后匹配 `path == root` 或 `path.startswith(root + "/")` |
| 门禁显示通过，合并后才发现 AI 新建了十几个未跟踪脚本 | `git diff` 系列命令不包含尚未加入索引的 untracked 文件 | 门禁补充 `git ls-files --others --exclude-standard -z` 检查未跟踪文件，或先 `git add` / `git add -N` |
| 把外部目录文件 `git mv` 移进 `src` 绕过了路径白名单 | 只校验了重命名后的新路径 `path`，没校验旧路径 `oldpath` | 开启 `allow_renames` 时同时要求 `oldpath` 和 `newpath` 都在允许路径集合内 |
| 脚本日志里中文文件名变成一堆反斜杠加三位数字的乱码 | 非 `-z` 模式 `core.quotepath=true` 把 UTF-8 字节按八进制转义输出 | 统一用 `git diff -z` 并按 UTF-8 解码字节串，不要手动解非 `-z` 的 C 引号字符串 |

## 进阶实测：暂存盲区与未跟踪漏网实证、重命名跨目录逃逸、批量删除比例与中文路径八进制转义

进阶脚本构造 7 个独立隔离仓库专门攻击门禁的「看不见」与「绕得过」场景，9 项检查全部为 `true`。

```python
import os
import subprocess
import tempfile
from pathlib import Path


def parse_numstat_z(raw):
    if not raw:
        return []
    text = raw.decode('utf-8')
    if text.endswith('\0'):
        text = text[:-1]
    if not text:
        return []
    tokens = text.split('\0')
    entries = []
    i = 0
    while i < len(tokens):
        parts = tokens[i].split('\t')
        a_s, d_s = parts[0], parts[1]
        third = parts[2] if len(parts) > 2 else ''
        is_bin = a_s == '-' and d_s == '-'
        added = None if is_bin else int(a_s)
        deleted = None if is_bin else int(d_s)
        if third == '':
            entries.append({
                'path': tokens[i + 2], 'oldpath': tokens[i + 1],
                'added': added, 'deleted': deleted, 'binary': is_bin, 'renamed': True,
            })
            i += 3
        else:
            entries.append({
                'path': third, 'oldpath': None,
                'added': added, 'deleted': deleted, 'binary': is_bin, 'renamed': False,
            })
            i += 1
    return entries


def path_allowed(path, allowed):
    for item in allowed:
        norm = item.rstrip('/')
        if path == norm or path.startswith(norm + '/'):
            return True
    return False


def check_gate(entries, allowed=('src',), max_files=5, max_total_lines=200, allow_binary=False, allow_renames=False, mass_delete_ratio=0.0):
    reasons = []
    total_add = sum((e['added'] or 0) for e in entries)
    total_del = sum((e['deleted'] or 0) for e in entries)
    outside = any(
        (not path_allowed(e['path'], allowed)) or (e['renamed'] and e['oldpath'] is not None and not path_allowed(e['oldpath'], allowed))
        for e in entries
    )
    if len(entries) > max_files:
        reasons.append('too_many_files')
    if outside:
        reasons.append('outside_allowlist')
    if total_add + total_del > max_total_lines:
        reasons.append('line_budget_exceeded')
    if (not allow_binary) and any(e['binary'] for e in entries):
        reasons.append('binary_change')
    if (not allow_renames) and any(e['renamed'] for e in entries):
        reasons.append('rename_change')
    if mass_delete_ratio > 0 and total_del >= 20 and total_del > total_add * mass_delete_ratio:
        reasons.append('mass_deletion')
    return (len(reasons) == 0, reasons)


def make_repo():
    td = tempfile.TemporaryDirectory(dir='D:/tmp')
    repo = Path(td.name) / 'repo'
    repo.mkdir()
    env = {**os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': str(Path(td.name) / 'g.ini'), 'GIT_PAGER': 'cat'}
    def git(*args):
        r = subprocess.run(['git', *args], cwd=str(repo), env=env, capture_output=True)
        if r.returncode != 0:
            raise RuntimeError(r.stderr.decode('utf-8', 'replace'))
        return r.stdout
    git('init', '-q')
    git('config', 'core.autocrlf', 'false')
    git('config', 'core.quotepath', 'true')
    (repo / 'src').mkdir()
    (repo / 'outside').mkdir()
    (repo / 'src' / 'a.py').write_bytes(b'a1\na2\na3\n')
    (repo / 'src' / 'big.py').write_bytes((''.join(f'line {i}\n' for i in range(60))).encode('utf-8'))
    (repo / 'outside' / 'secret.txt').write_bytes(b'secret1\nsecret2\n')
    git('add', '.')
    git('-c', 'user.name=T', '-c', 'user.email=t@e.com', 'commit', '-qm', 'init')
    return td, repo, git


def numstat(git, args):
    return parse_numstat_z(git('diff', '--numstat', '-z', '-M', *args))


def main():
    checks = {}

    td, repo, git = make_repo()
    try:
        (repo / 'src' / 'a.py').write_bytes(b'a1 staged\na2\na3\n')
        git('add', 'src/a.py')
        (repo / 'src' / 'big.py').write_bytes(b'big unstaged\n')
        only_cached = {e['path'] for e in numstat(git, ['--cached'])}
        head_all = {e['path'] for e in numstat(git, ['HEAD'])}
        checks['staged_only_diff_misses_unstaged_changes_while_head_diff_catches_them_bool'] = (
            only_cached == {'src/a.py'} and head_all == {'src/a.py', 'src/big.py'}
        )
    finally:
        td.cleanup()

    td, repo, git = make_repo()
    try:
        (repo / 'src' / 'new_untracked.py').write_bytes(b'u1\nu2\nu3\n')
        diff_before = numstat(git, ['HEAD'])
        untracked_ls = [p for p in git('ls-files', '--others', '--exclude-standard', '-z').decode('utf-8').split('\0') if p]
        git('add', '-N', 'src/new_untracked.py')
        diff_after_it = numstat(git, ['HEAD'])
        checks['untracked_files_invisible_to_git_diff_until_intent_to_add_bool'] = (
            diff_before == [] and untracked_ls == ['src/new_untracked.py']
            and len(diff_after_it) == 1 and diff_after_it[0]['path'] == 'src/new_untracked.py' and diff_after_it[0]['added'] == 3
        )
    finally:
        td.cleanup()

    td, repo, git = make_repo()
    try:
        git('mv', 'outside/secret.txt', 'src/moved.txt')
        es = numstat(git, ['--cached'])
        e0 = es[0]
        ok_narrow, rs_narrow = check_gate(es, allowed=('src',), allow_renames=True)
        ok_wide, _ = check_gate(es, allowed=('src', 'outside'), allow_renames=True)
        checks['rename_allowlist_checks_both_old_and_new_path_against_escape_bool'] = (
            e0['renamed'] and e0['oldpath'] == 'outside/secret.txt' and e0['path'] == 'src/moved.txt'
            and (not ok_narrow) and ('outside_allowlist' in rs_narrow) and ok_wide
        )
    finally:
        td.cleanup()

    td, repo, git = make_repo()
    try:
        (repo / 'src' / 'big.py').write_bytes(b'only one line left\n')
        es = numstat(git, ['HEAD'])
        ok_g, rs_g = check_gate(es, allowed=('src',), max_total_lines=500, mass_delete_ratio=3.0)
        ok_off, rs_off = check_gate(es, allowed=('src',), max_total_lines=500)
        checks['mass_deletion_ratio_rule_catches_large_deletion_with_small_addition_bool'] = (
            (not ok_g) and ('mass_deletion' in rs_g) and ok_off and rs_off == []
        )
    finally:
        td.cleanup()

    td, repo, git = make_repo()
    try:
        (repo / 'src' / 'a.py').write_bytes(b'x1\nx2\nx3\n')
        es = numstat(git, ['HEAD'])
        e0 = es[0]
        ok_6, _ = check_gate(es, allowed=('src',), max_total_lines=6)
        ok_5, rs_5 = check_gate(es, allowed=('src',), max_total_lines=5)
        checks['max_total_lines_counts_both_added_and_deleted_lines_bool'] = (
            e0['added'] == 3 and e0['deleted'] == 3 and ok_6 and (not ok_5) and ('line_budget_exceeded' in rs_5)
        )
        (repo / 'src' / 'a.py').unlink()
        es_del = numstat(git, ['HEAD'])
        da = [e for e in es_del if e['path'] == 'src/a.py'][0]
        checks['deleted_whole_file_parsed_with_zero_added_and_exact_deleted_lines_bool'] = da['added'] == 0 and da['deleted'] == 3 and da['binary'] is False
    finally:
        td.cleanup()

    td, repo, git = make_repo()
    try:
        zh_name = 'src/配置文件.txt'
        (repo / 'src' / '配置文件.txt').write_bytes(b'zh content\n')
        git('add', '-N', zh_name)
        z_es = numstat(git, ['HEAD'])
        non_z_raw = git('diff', '--numstat', 'HEAD')
        empty_cached = git('diff', '--numstat', '-z', '--cached')
        checks['utf8_filename_z_mode_raw_bytes_vs_non_z_quotepath_octal_escapes_bool'] = (
            len(z_es) == 1 and z_es[0]['path'] == zh_name and (b'\\' in non_z_raw) and (zh_name.encode('utf-8') not in non_z_raw)
        )
        checks['empty_diff_parses_to_empty_list_and_gate_passes_bool'] = (
            parse_numstat_z(b'') == [] and parse_numstat_z(empty_cached) == [] and check_gate([]) == (True, [])
        )
        checks['multiple_allowlist_prefixes_trailing_slash_normalized_bool'] = (
            path_allowed('src/x.py', ('src/', 'tests')) and path_allowed('tests/t.py', ('src/', 'tests'))
            and not path_allowed('tests2/t.py', ('src/', 'tests'))
        )
    finally:
        td.cleanup()

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
staged_only_diff_misses_unstaged_changes_while_head_diff_catches_them_bool=true
untracked_files_invisible_to_git_diff_until_intent_to_add_bool=true
rename_allowlist_checks_both_old_and_new_path_against_escape_bool=true
mass_deletion_ratio_rule_catches_large_deletion_with_small_addition_bool=true
max_total_lines_counts_both_added_and_deleted_lines_bool=true
deleted_whole_file_parsed_with_zero_added_and_exact_deleted_lines_bool=true
utf8_filename_z_mode_raw_bytes_vs_non_z_quotepath_octal_escapes_bool=true
empty_diff_parses_to_empty_list_and_gate_passes_bool=true
multiple_allowlist_prefixes_trailing_slash_normalized_bool=true
```

门禁的价值不在于能数行数，而在于攻击者（或失控的 AI）不能让它「看漏」。前两组实测把两个最大盲区用数据钉死：`staged_only_diff_misses_unstaged_changes_while_head_diff_catches_them_bool=true` 在已暂存 `src/a.py`、又未暂存修改 `src/big.py` 的仓库上验证 `--cached` 集合精确为 `{'src/a.py'}` 而 `HEAD` 集合精确为 `{'src/a.py', 'src/big.py'}`；`untracked_files_invisible_to_git_diff_until_intent_to_add_bool=true` 验证新建 3 行未跟踪文件在 `git diff HEAD` 里条目为空列表 `[]`、只有 `git ls-files --others` 能列出它，而执行一次 `git add -N src/new_untracked.py`（只登记意图、不真正暂存内容）后 `git diff HEAD` 立刻出现该文件且 `added = 3`——`git add -N` 是编写 diff 类门禁时把新文件纳入视图的极轻量官方手段（同时提醒：如果门禁是在 AI 工作副本上运行，`git add -N` 会修改索引状态，审查完应按工作流清理索引或在临时索引副本里跑，见注意事项）。

路径逃逸与破坏性修改方面，`rename_allowlist_checks_both_old_and_new_path_against_escape_bool=true` 把仓库外的 `outside/secret.txt` 重命名进 `src/moved.txt`：只放行 `src` 的白名单即便 `allow_renames = True` 依然拦截（原因码含 `outside_allowlist`），只有把 `outside` 也加入允许范围才通过；`mass_deletion_ratio_rule_catches_large_deletion_with_small_addition_bool=true` 把 60 行文件删成 1 行（删除 60、新增 1）在 `mass_delete_ratio = 3.0` 下触发 `mass_deletion` 原因码，而关闭该比例规则时不误伤；`max_total_lines_counts_both_added_and_deleted_lines_bool=true` 用「删 3 行加 3 行」验证总行数预算是 `added + deleted`（共 6 行而不是 3 行），`max_total_lines = 6` 过、`=5` 拦；`deleted_whole_file_parsed_with_zero_added_and_exact_deleted_lines_bool=true` 验证整文件删除条目解析为 `added = 0, deleted=3, binary=False` 正常计入统计。

最后是路径编码与边界收尾：`utf8_filename_z_mode_raw_bytes_vs_non_z_quotepath_octal_escapes_bool=true` 在 `core.quotepath = true` 的仓库里实测中文文件名 `src/配置文件.txt`——`-z` 解析出的路径与中文原串完全相等，非 `-z` 原始输出包含反斜杠八进制转义且不含原始中文 UTF-8 字节；`empty_diff_parses_to_empty_list_and_gate_passes_bool=true` 确认空字节输入、空 diff 字节流都解析为 `[]` 且空列表门禁返回 `(True, [])`（注意空 diff 放行意味着「没改动」本身通过爆炸半径门禁，若你的门禁还要求「必须有改动」需在上层额外判断非空）；`multiple_allowlist_prefixes_trailing_slash_normalized_bool=true` 验证 `'src/'` 与 `'tests'` 两种带不带尾斜杠的白名单写法行为一致，`tests/t.py` 放行而 `tests2/t.py` 拒绝。

## 注意事项与适用边界

- 本文的 `git add -N`（intent-to-add）虽然能让新文件出现在 `git diff HEAD` 中，但它会修改当前仓库索引；无人值守门禁建议先 `git add -A` 后审查提交，或结合 `git ls-files` 只读查询避免改索引。
- `git diff` 不感知被 `.gitignore` 忽略的文件（如 `.env.local` 若被 ignore 或 `node_modules`），若敏感配置目录被 ignore 但怕被 AI 篡改，还需结合文件系统快照校验。
- 行数预算只衡量改动规模不衡量语义质量——几行核心加密算法或鉴权逻辑的改动风险可能比几十行文案更大，门禁应与受保护路径（CODEOWNERS 或强制人工审批目录）配合。
- 重命名相似度阈值（如 `-M`、`-M50%`）会影响 Git 把变更识别为「一条重命名」还是「删旧加新」，门禁策略若禁止重命名，两种形态都应纳入文件数与删除预算。

