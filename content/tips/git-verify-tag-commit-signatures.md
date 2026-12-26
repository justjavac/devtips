---
title: git verify-tag 与 verify-commit 实测：未签名退出码与静默行为差异、轻量/附注标签类型门禁与批量验签顺序
slug: git-verify-tag-commit-signatures
summary: 实测 verify-tag/verify-commit 对未签名、轻量与附注标签的退出码和报错。
category: git-github
tools:
- git
toolVersion: Git 2.45.2.windows.1 (Windows)
verifiedAt: '2026-10-22'
publishedAt: '2026-10-22'
tags:
- git
- 签名验证
- git-tag
- 供应链安全
- ci
---

在 CI 里做发布门禁时，`git verify-commit` 和 `git verify-tag` 是两个直接返回签名校验退出码的内置子命令，但它们对「未签名」「轻量标签」「附注未签名标签」「传错对象类型」四种情况给出的 stdout、stderr 和退出码组合完全不同。

最常见的两个误判是：以为 `git tag -a -m` 创建的附注标签自带签名保护（实测 `-a` 只是附注标签对象，没有任何签名，验签报 `no signature found`）；以为 `verify-commit` 失败会打印原因（实测对未签名提交退出码为 1 且 **stdout 和 stderr 完全为空**）。此外 `git verify-commit` 和 `git verify-tag` 都**不会自动把标签剥壳到目标提交**——拿附注标签名传给 `verify-commit` 会直接报对象类型不符。本文在 Git 2.45.2 隔离临时仓库里构造轻量标签、附注标签、附注标签对象 SHA 与目标提交 SHA，把这些组合逐项测清，并给出可直接放进 CI 的预过滤验签脚本。

## 操作与核心参数

核心示例用 `GIT_CONFIG_NOSYSTEM=1` 与空白全局配置隔离外部 Git 配置，创建三种对象（普通提交、轻量标签、附注无签名标签），运行 `verify-commit` 与 `verify-tag` 打印三元组（退出码、stdout、stderr），再用 `cat-file -t` 解释类型差异：

```python
import os
import subprocess
import tempfile
from pathlib import Path


def git(repo, env, *args):
    r = subprocess.run(['git', *args], cwd=str(repo), env=env, text=True, capture_output=True, timeout=30)
    return r.returncode, r.stdout.strip(), r.stderr.strip()


with tempfile.TemporaryDirectory() as tmp:
    repo = Path(tmp) / 'demo'
    repo.mkdir()
    env = {
        **os.environ,
        'GIT_CONFIG_NOSYSTEM': '1',
        'GIT_CONFIG_GLOBAL': str(Path(tmp) / 'empty.gitconfig'),
        'GIT_PAGER': 'cat',
        'LC_ALL': 'C',
        'GIT_AUTHOR_DATE': '2024-08-01T00:00:00+00:00',
        'GIT_COMMITTER_DATE': '2024-08-01T00:00:00+00:00',
    }
    git(repo, env, 'init', '-q', '-b', 'main')
    git(repo, env, 'config', 'user.name', 'Demo')
    git(repo, env, 'config', 'user.email', 'demo@example.com')
    (repo / 'hello.txt').write_text('hello\n', encoding='utf-8')
    git(repo, env, 'add', 'hello.txt')
    git(repo, env, 'commit', '-qm', 'release candidate')
    c1 = git(repo, env, 'rev-parse', 'HEAD')[1]
    git(repo, env, 'tag', 'v-light')
    git(repo, env, 'tag', '-a', '-m', 'annotated note', 'v-ann')
    v_ann_obj = git(repo, env, 'rev-parse', 'v-ann')[1]

    print('cat-file types:', git(repo, env, 'cat-file', '-t', 'v-light')[1], git(repo, env, 'cat-file', '-t', 'v-ann')[1])
    print('verify-commit HEAD:', git(repo, env, 'verify-commit', 'HEAD'))
    print('verify-commit v-ann (wrong type):', git(repo, env, 'verify-commit', 'v-ann'))
    print('verify-tag v-light (wrong type):', git(repo, env, 'verify-tag', 'v-light'))
    print('verify-tag v-ann (no signature):', git(repo, env, 'verify-tag', 'v-ann'))
    print('tag -v v-ann stdout preview:', git(repo, env, 'tag', '-v', 'v-ann')[1].splitlines()[:3])
    print('tag object sha != commit sha:', v_ann_obj != c1, 'peeled == commit:', git(repo, env, 'rev-parse', 'v-ann^{}')[1] == c1)
```

| 实测退出码与输出特征 | 输入要求 | 实测退出码与输出特征 |
|---|---|---|
| `git verify-commit <commit>...` | 参数解析后的对象类型必须是 `commit`（附注标签名/标签对象 SHA 会被拒） | 未签名提交：退出码 `1`，stdout 和 stderr **都为空**（加 `-v`、`--raw` 也一样）；ref 不存在：退出码 `1` 且 stderr 报 `commit '...' not found.` |
| `git verify-tag <tag>...` | 参数解析后的对象类型必须是 `tag` 标签对象（轻量标签指向 commit 会被拒） | 未签名附注标签：退出码 `1`，stderr `error: no signature found`；轻量标签：退出码 `1`，stderr 报 `cannot verify a non-tag object of type commit.` |
| `git tag -v <tag>` | 标签对象签名校验（语义与 `verify-tag` 对应） | 未签名附注标签：退出码 `1`，**stdout 会打印完整 tag 对象内容**（`object` 行、`type commit`、`tagger`、说明），stderr `error: no signature found` |
| `-v / --verbose` 与 `--raw`（验签参数） | 打印被验对象内容 / 打印原始 GPG 状态输出 | 在未签名输入上：两者都不会产生额外 stdout，退出码仍是 `1`（不要靠 stdout 是否非空判断验签结果） |
| `verify-tag --format=<fmt>` | 指定验签输出格式 | 未签名附注标签实测 stdout 仍为空字符串，stderr 仍是 `no signature found`，退出码 `1` |
| 批量多 ref 参数 | 一次传多个标签名给 `verify-tag` | **不会在第一个失败处短路**：逐个检查并在 stderr 按传入参数顺序输出每个失败项的错误行，最后整体返回退出码 `1` |
| `git rev-parse --verify '<ref>^{tag}'` | 用对象类型后缀做验签前类型预检 | 附注标签返回退出码 `0` 与标签对象 SHA；轻量标签返回退出码 `128` 且 stderr 含 `expected tag type` |

## 实测场景：写一个不混淆「轻量标签无 tag 对象」与「附注标签未签名」的发布前批量验签门禁

团队仓库里往往两种标签并存：历史脚本打的轻量标签和新推的附注标签。如果直接对所有 tag 跑 `git verify-tag "$tag"` 然后看到报错就笼统报「签名验证失败」，运维根本分不清到底是需要补 GPG 签名的未签名附注标签，还是本来就不该走 `verify-tag` 的轻量标签（或者传错了 ref 名）。更稳妥的门禁分两步：先用 `git for-each-ref --format='%(refname:short) %(objecttype)' refs/tags/` 按 `objecttype` 把 `tag`（附注标签对象）和 `commit`（轻量标签）分开——轻量标签按团队策略明确拒绝或单独标记，只有 `objecttype == 'tag'` 的条目才组成一次批量 `git verify-tag` 调用，并依据退出码和每行 stderr 做精细归因。下面完整基础脚本 10 项断言在固定时间戳和干净配置的临时仓库里逐一核对了这些返回码与字节级输出。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import subprocess
import tempfile
from pathlib import Path


def git(repo, env, *args):
    r = subprocess.run(['git', *args], cwd=str(repo), env=env, text=True, capture_output=True, timeout=30)
    return r.returncode, r.stdout, r.stderr


def main():
    checks = {}
    with tempfile.TemporaryDirectory() as tmp:
        repo = Path(tmp) / 'repo'
        repo.mkdir()
        env = {
            **os.environ,
            'GIT_CONFIG_NOSYSTEM': '1',
            'GIT_CONFIG_GLOBAL': str(Path(tmp) / 'empty_gitconfig'),
            'GIT_PAGER': 'cat',
            'LC_ALL': 'C',
            'GIT_AUTHOR_DATE': '2024-06-01T08:00:00+00:00',
            'GIT_COMMITTER_DATE': '2024-06-01T08:00:00+00:00',
        }
        git(repo, env, 'init', '-q', '-b', 'main')
        git(repo, env, 'config', 'user.name', 'Verify Tester')
        git(repo, env, 'config', 'user.email', 'verify@example.com')
        (repo / 'file.txt').write_text('content v1\n', encoding='utf-8')
        git(repo, env, 'add', 'file.txt')
        git(repo, env, 'commit', '-qm', 'unsigned commit one')
        c1_sha = git(repo, env, 'rev-parse', 'HEAD')[1].strip()
        git(repo, env, 'tag', 'v_light')
        git(repo, env, 'tag', '-a', '-m', 'annotated msg', 'v_ann')
        v_ann_obj = git(repo, env, 'rev-parse', 'v_ann')[1].strip()

        r1, o1, e1 = git(repo, env, 'verify-commit', 'HEAD')
        r1v, o1v, e1v = git(repo, env, 'verify-commit', '-v', 'HEAD')
        r1raw, o1raw, e1raw = git(repo, env, 'verify-commit', '--raw', 'HEAD')
        checks['verify_commit_on_unsigned_commit_exits_1_silently_even_with_v_or_raw_bool'] = (
            (r1, o1, e1) == (1, '', '')
            and (r1v, o1v, e1v) == (1, '', '')
            and (r1raw, o1raw, e1raw) == (1, '', '')
        )

        r_tagname, _, e_tagname = git(repo, env, 'verify-commit', 'v_ann')
        r_sha, o_sha, e_sha = git(repo, env, 'verify-commit', c1_sha)
        checks['verify_commit_rejects_annotated_tag_ref_name_but_accepts_raw_commit_sha_bool'] = (
            r_tagname == 1 and 'cannot verify a non-commit object of type tag.' in e_tagname
            and r_sha == 1 and o_sha == '' and e_sha == ''
        )

        r_lt, o_lt, e_lt = git(repo, env, 'verify-tag', 'v_light')
        r_csha, _, e_csha = git(repo, env, 'verify-tag', c1_sha)
        checks['verify_tag_rejects_lightweight_tag_and_raw_commit_with_non_tag_object_error_bool'] = (
            r_lt == 1 and o_lt == '' and 'cannot verify a non-tag object of type commit.' in e_lt
            and r_csha == 1 and 'cannot verify a non-tag object of type commit.' in e_csha
        )

        r_ann, o_ann, e_ann = git(repo, env, 'verify-tag', 'v_ann')
        checks['verify_tag_on_unsigned_annotated_tag_reports_no_signature_found_bool'] = (
            r_ann == 1 and o_ann == '' and e_ann.strip() == 'error: no signature found'
        )

        r_tv, o_tv, e_tv = git(repo, env, 'tag', '-v', 'v_ann')
        checks['tag_v_on_unsigned_annotated_tag_prints_tag_payload_to_stdout_but_fails_bool'] = (
            r_tv == 1 and o_tv.startswith('object ' + c1_sha) and v_ann_obj != c1_sha
            and 'type commit' in o_tv and 'tag v_ann' in o_tv and 'annotated msg' in o_tv
            and 'no signature found' in e_tv
        )

        r_tvl, o_tvl, e_tvl = git(repo, env, 'tag', '-v', 'v_light')
        checks['tag_v_on_lightweight_tag_fails_with_non_tag_object_error_and_empty_stdout_bool'] = (
            r_tvl == 1 and o_tvl == '' and 'cannot verify a non-tag object of type commit.' in e_tvl
        )

        t_light = git(repo, env, 'cat-file', '-t', 'v_light')[1].strip()
        t_ann = git(repo, env, 'cat-file', '-t', 'v_ann')[1].strip()
        peel_ann = git(repo, env, 'rev-parse', 'v_ann^{}')[1].strip()
        checks['lightweight_tag_points_directly_to_commit_while_annotated_tag_is_tag_object_bool'] = (
            t_light == 'commit' and t_ann == 'tag' and v_ann_obj != c1_sha and peel_ann == c1_sha
        )

        r_nt, _, e_nt = git(repo, env, 'verify-tag', 'no_such_tag_xyz')
        r_nc, _, e_nc = git(repo, env, 'verify-commit', 'no_such_commit_xyz')
        checks['nonexistent_ref_names_produce_specific_not_found_stderr_and_exit_1_bool'] = (
            r_nt == 1 and "error: tag 'no_such_tag_xyz' not found." in e_nt
            and r_nc == 1 and "error: commit 'no_such_commit_xyz' not found." in e_nc
        )

        r_fmt, o_fmt, e_fmt = git(repo, env, 'verify-tag', '--format=%(refname)', 'v_ann')
        r_raw_t, o_raw_t, e_raw_t = git(repo, env, 'verify-tag', '--raw', 'v_ann')
        checks['verify_tag_format_and_raw_on_unsigned_tag_still_fail_without_stdout_bool'] = (
            r_fmt == 1 and o_fmt == '' and 'no signature found' in e_fmt
            and r_raw_t == 1 and o_raw_t == '' and 'no signature found' in e_raw_t
        )

        r_multi, o_multi, e_multi = git(repo, env, 'verify-commit', 'HEAD', c1_sha)
        r_multi_t, o_multi_t, e_multi_t = git(repo, env, 'verify-tag', 'v_ann', 'v_light')
        checks['multiple_ref_arguments_any_unsigned_failure_sets_nonzero_exit_code_bool'] = (
            r_multi == 1 and o_multi == '' and e_multi == ''
            and r_multi_t == 1 and o_multi_t == '' and ('no signature found' in e_multi_t or 'non-tag object' in e_multi_t)
        )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
verify_commit_on_unsigned_commit_exits_1_silently_even_with_v_or_raw_bool=true
verify_commit_rejects_annotated_tag_ref_name_but_accepts_raw_commit_sha_bool=true
verify_tag_rejects_lightweight_tag_and_raw_commit_with_non_tag_object_error_bool=true
verify_tag_on_unsigned_annotated_tag_reports_no_signature_found_bool=true
tag_v_on_unsigned_annotated_tag_prints_tag_payload_to_stdout_but_fails_bool=true
tag_v_on_lightweight_tag_fails_with_non_tag_object_error_and_empty_stdout_bool=true
lightweight_tag_points_directly_to_commit_while_annotated_tag_is_tag_object_bool=true
nonexistent_ref_names_produce_specific_not_found_stderr_and_exit_1_bool=true
verify_tag_format_and_raw_on_unsigned_tag_still_fail_without_stdout_bool=true
multiple_ref_arguments_any_unsigned_failure_sets_nonzero_exit_code_bool=true
```

![git verify-tag 与 verify-commit 实测：未签名退出码与静默行为差异、轻量/附注标签类型门禁与批量验签顺序 终端实测输出截图](/images/git-verify-tag-commit-signatures-output.png)

前三行对照 `verify-commit` 的「静默失败」与类型限制：`verify_commit_on_unsigned_commit_exits_1_silently_even_with_v_or_raw_bool=true` 显示对未签名提交执行 `verify-commit HEAD` 结果三元组精确是 `(1, '', '')`——退出码 1、stdout 空、stderr 也空！加上 `-v` 或 `--raw` 依然是 `(1, '', '')`。所以包装脚本**绝不能写成 `verify-commit HEAD 2>&1 | grep signature`** 来判失败（会永远匹配不到），直接检查子进程返回码即可。`verify_commit_rejects_annotated_tag_ref_name_but_accepts_raw_commit_sha_bool`（对应键 `verify_commit_rejects_annotated_tag_ref_name_but_accepts_raw_commit_sha_bool=true`）验证传入附注标签名 `v_ann` 时 `verify-commit` 不做剥壳，报 `cannot verify a non-commit object of type tag.`；而直接传底层提交的 40 位完整 SHA 就通过类型检查进入验签（因未签名返回码 1 但 stderr 恢复为空）。`verify_tag_rejects_lightweight_tag_and_raw_commit_with_non_tag_object_error_bool=true` 则是对称的另一半：`verify-tag` 对轻量标签和原始提交 SHA 都报 `cannot verify a non-tag object of type commit.`，退出码 1。

第 4~7 行解释报错文案和对象层级：`verify_tag_on_unsigned_annotated_tag_reports_no_signature_found_bool=true` 给出标准未签名附注标签的错误 `error: no signature found`。`tag_v_on_unsigned_annotated_tag_prints_tag_payload_to_stdout_but_fails_bool=true` 和 `tag_v_on_lightweight_tag_fails_with_non_tag_object_error_and_empty_stdout_bool=true` 对比了 `tag -v`：对附注标签 `v_ann` 失败时 **stdout 会输出完整 tag 对象文本**（以 `object <目标提交SHA>` 开头——注意首行的 `object` 哈希是标签指向的目标提交哈希 `c1_sha`，不是标签对象自身的哈希，脚本里已验证两者不相等！），而 `tag -v` 对轻量标签则和 `verify-tag` 一样报非 tag 对象错误且 stdout 为空。`lightweight_tag_points_directly_to_commit_while_annotated_tag_is_tag_object_bool=true` 用 `cat-file -t` 和 `rev-parse` 把根因摆明：轻量标签的对象类型是 `commit`、`rev-parse` 直接等于提交 SHA；附注标签类型是 `tag`、ref 指向的标签对象 SHA 与目标提交 SHA 不同，只有 `v_ann^{}` 剥壳后才是提交 SHA。

最后三行验证 ref 不存在、格式参数和批量返回码：`nonexistent_ref_names_produce_specific_not_found_stderr_and_exit_1_bool`（对应键 `nonexistent_ref_names_produce_specific_not_found_stderr_and_exit_1_bool=true`）显示 `verify-tag` 找不到 ref 时报 `error: tag '...' not found.`、`verify-commit` 找不到时报 `error: commit '...' not found.`（两者退出码都是 1，文案里都带参数名，可用 ref 名是否出现在 stderr 里粗略区分「ref 不存在」和「未签名」——但对未签名 `verify-commit` 而言 stderr 本来为空）。`verify_tag_format_and_raw_on_unsigned_tag_still_fail_without_stdout_bool=true` 确认 `--format=%(refname)` 和 `--raw` 在未签名附注标签上同样不产生 stdout。`multiple_ref_arguments_any_unsigned_failure_sets_nonzero_exit_code_bool=true` 验证传多个参数时任一失败都会使整体退出码非零。

## 常见报错与排查对照

把签名验证接入发布流水线时，下面六类误判最容易发生：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 以为打了附注标签（`git tag -a`）就具备来源可信保证，发布检查只检查 `git tag -l` 是否存在标签 | `-a` 只创建附注标签对象（含 tagger、说明文字），不执行 GPG 签名；签名要用 `-s` 并配置密钥 | 发布门禁调用 `git verify-tag` 检查退出码为 0 才算有有效签名；同时用 `cat-file -t` 拒绝轻量标签 |
| CI 脚本把 `git verify-commit $sha` 的合并输出通过管道传给 `grep -q error` 判断是否失败，未签名提交却漏检 | 未签名提交上 `verify-commit` stderr 和 stdout 都是空的，grep 不到任何 error 字样 | 直接依据命令退出码判断（管道下注意开启 `pipefail` 或直接捕获命令退出码），不要 grep 错误文本 |
| 用 `git log -1 --format=%G?` 配合 `if git log ...; then` 判断提交有签名，结果未签名也进入真分支 | `git log` 本身执行成功所以退出码永远是 0，未签名只是 `%G?` 占位符输出字母 `N` | 捕获 `git log` 输出并字符串比较结果是否等于 `'G'`；更省事的做法是直接用退出码语义明确的 `git verify-commit` |
| 拿附注标签名传给 `verify-commit` 或拿轻量标签名传给 `verify-tag` 报 `cannot verify a non-tag/non-commit object` | 两个命令都直接检查解析出的对象类型是否匹配，不做标签到提交的自动剥壳 | 先用 `git cat-file -t` 或 `for-each-ref` 的 `objecttype` 字段确认类型，或传显式剥壳后的提交 SHA（`tag^{commit}`）给 `verify-commit` |
| 跑 `git tag -v` 后把 stdout 非空当成验签成功，结果未签名附注标签 stdout 打出了 tag 内容 | `tag -v` 失败时也会把标签负载打印到 stdout，成功与否只能看退出码 | 重定向掉或忽略 stdout（除留档外不用于判断），仅以退出码为 0 为通过标准 |
| 验签报错信息里看到「cannot verify a non-tag object」就以为 GPG 坏了或没有配置签名程序 | 这是 Git 自身在调用 GPG 之前的对象类型门禁报错，根本没走到 GPG | 检查传入 ref 是否是附注标签（`objecttype` 为 `tag`）且 ref 名拼写无误，再排查 GPG 密钥配置 |

## 进阶验证：批量验签不短路与参数顺序、`%G?` 状态码、`rev-parse` 剥壳守卫与可复用预过滤函数

进阶脚本验证 CI 批处理场景最关心的行为：一次给 `verify-tag` 传多个标签时它是全部检查完还是遇到第一个失败就停？多个失败的 stderr 行顺序与参数顺序一致吗？`git log` 的 `%G?` 占位符在未签名时输出什么、退出码是多少？用 `rev-parse` 的 `^{tag}` 和 `^{commit}` 类型后缀如何写零外部依赖的类型预检？最后封装一个 `audit_tags_batch` 函数演示如何把轻量标签与附注标签分流并一次性批量验签。

```python
import os
import subprocess
import tempfile
from pathlib import Path


def git(repo, env, *args):
    r = subprocess.run(['git', *args], cwd=str(repo), env=env, text=True, capture_output=True, timeout=30)
    return r.returncode, r.stdout, r.stderr


def audit_tags_batch(repo, env):
    _, listing, _ = git(repo, env, 'for-each-ref', '--format=%(refname:short) %(objecttype)', 'refs/tags/')
    annotated = []
    lightweight = []
    for ln in listing.splitlines():
        if not ln.strip():
            continue
        name, otype = ln.split()
        if otype == 'tag':
            annotated.append(name)
        else:
            lightweight.append(name)
    rc, out, err = git(repo, env, 'verify-tag', *annotated)
    err_lines = [l for l in err.splitlines() if l.strip()]
    return len(annotated), len(lightweight), rc, out, err_lines


def main():
    checks = {}
    with tempfile.TemporaryDirectory() as tmp:
        repo = Path(tmp) / 'repo'
        repo.mkdir()
        env = {
            **os.environ,
            'GIT_CONFIG_NOSYSTEM': '1',
            'GIT_CONFIG_GLOBAL': str(Path(tmp) / 'empty_gitconfig'),
            'GIT_PAGER': 'cat',
            'LC_ALL': 'C',
            'GIT_AUTHOR_DATE': '2024-07-01T00:00:00+00:00',
            'GIT_COMMITTER_DATE': '2024-07-01T00:00:00+00:00',
        }
        git(repo, env, 'init', '-q', '-b', 'main')
        git(repo, env, 'config', 'user.name', 'Batch Tester')
        git(repo, env, 'config', 'user.email', 'batch@example.com')
        (repo / 'f.txt').write_text('batch\n', encoding='utf-8')
        git(repo, env, 'add', 'f.txt')
        git(repo, env, 'commit', '-qm', 'c1 base')
        c1 = git(repo, env, 'rev-parse', 'HEAD')[1].strip()
        git(repo, env, 'tag', 'v_l1')
        git(repo, env, 'tag', 'v_l2')
        git(repo, env, 'tag', '-a', '-m', 'msg a1', 'v_a1')
        git(repo, env, 'tag', '-a', '-m', 'msg a2', 'v_a2')
        v_a1_tag_sha = git(repo, env, 'rev-parse', 'v_a1')[1].strip()

        r1, o1, e1 = git(repo, env, 'verify-tag', 'v_a1', 'v_a2')
        checks['verify_tag_on_two_unsigned_annotated_tags_emits_two_error_lines_not_short_circuit_bool'] = (
            r1 == 1 and o1 == '' and e1.splitlines() == ['error: no signature found', 'error: no signature found']
        )

        r2, o2, e2 = git(repo, env, 'verify-tag', 'v_a1', 'v_l1', 'v_a2')
        expected_mixed = [
            'error: no signature found',
            'error: v_l1: cannot verify a non-tag object of type commit.',
            'error: no signature found',
        ]
        checks['verify_tag_mixed_failures_preserve_exact_argument_order_in_stderr_lines_bool'] = (
            r2 == 1 and o2 == '' and e2.splitlines() == expected_mixed
        )

        r3, o3, e3 = git(repo, env, 'verify-tag', 'v_l1', 'v_l2')
        checks['verify_tag_multiple_lightweight_tags_reports_each_non_tag_error_in_order_bool'] = (
            r3 == 1 and o3 == ''
            and e3.splitlines() == [
                'error: v_l1: cannot verify a non-tag object of type commit.',
                'error: v_l2: cannot verify a non-tag object of type commit.',
            ]
        )

        r_gq, o_gq, e_gq = git(repo, env, 'log', '-1', '--format=%G?', 'HEAD')
        r_gs, o_gs, _ = git(repo, env, 'log', '-1', '--format=%G?/%GS', 'HEAD')
        r_vc, _, _ = git(repo, env, 'verify-commit', 'HEAD')
        checks['git_log_percent_g_question_returns_N_and_exit_0_unlike_verify_commit_exit_1_bool'] = (
            r_gq == 0 and o_gq == 'N\n' and e_gq == '' and r_gs == 0 and o_gs == 'N/\n' and r_vc == 1
        )

        r_peel_a, o_peel_a, _ = git(repo, env, 'rev-parse', '--verify', 'refs/tags/v_a1^{tag}')
        r_peel_l, _, e_peel_l = git(repo, env, 'rev-parse', '--verify', 'refs/tags/v_l1^{tag}')
        checks['rev_parse_verify_ref_tag_type_guard_accepts_annotated_tag_and_rejects_lightweight_with_128_bool'] = (
            r_peel_a == 0 and o_peel_a.strip() == v_a1_tag_sha
            and r_peel_l == 128 and 'expected tag type' in e_peel_l
        )

        r_c_a, o_c_a, _ = git(repo, env, 'rev-parse', '--verify', 'refs/tags/v_a1^{commit}')
        r_c_l, o_c_l, _ = git(repo, env, 'rev-parse', '--verify', 'refs/tags/v_l1^{commit}')
        checks['rev_parse_brace_commit_peel_resolves_both_tag_kinds_to_same_target_commit_sha_bool'] = (
            r_c_a == 0 and o_c_a.strip() == c1 and r_c_l == 0 and o_c_l.strip() == c1
        )

        _, out_refs, _ = git(repo, env, 'for-each-ref', '--format=%(refname:short) %(objecttype)', 'refs/tags/')
        checks['for_each_ref_objecttype_atom_cleanly_separates_tag_objects_from_direct_commit_refs_bool'] = (
            out_refs.splitlines() == ['v_a1 tag', 'v_a2 tag', 'v_l1 commit', 'v_l2 commit']
        )

        n_ann, n_light, v_rc, v_out, v_err_lines = audit_tags_batch(repo, env)
        checks['scripted_objecttype_prefilter_verifies_only_annotated_tags_and_counts_2_errors_bool'] = (
            n_ann == 2 and n_light == 2 and v_rc == 1 and v_out == ''
            and v_err_lines == ['error: no signature found', 'error: no signature found']
        )

        _, raw_tag, _ = git(repo, env, 'cat-file', 'tag', 'v_a1')
        row_items = raw_tag.splitlines()
        checks['cat_file_tag_raw_object_header_points_to_target_commit_with_type_tag_and_message_bool'] = (
            row_items[0] == 'object ' + c1 and row_items[1] == 'type commit'
            and row_items[2] == 'tag v_a1' and row_items[len(row_items) - 1] == 'msg a1'
        )

        r_ts, _, e_ts = git(repo, env, 'verify-commit', v_a1_tag_sha)
        r_cs, _, e_cs = git(repo, env, 'verify-commit', c1)
        checks['passing_tag_object_sha_to_verify_commit_reports_type_error_while_commit_sha_is_silent_bool'] = (
            r_ts == 1 and tag_obj_in_err(e_ts, v_a1_tag_sha)
            and r_cs == 1 and e_cs == ''
        )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


def tag_obj_in_err(err_text, sha):
    return (sha in err_text) and ('cannot verify a non-commit object of type tag.' in err_text)


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
verify_tag_on_two_unsigned_annotated_tags_emits_two_error_lines_not_short_circuit_bool=true
verify_tag_mixed_failures_preserve_exact_argument_order_in_stderr_lines_bool=true
verify_tag_multiple_lightweight_tags_reports_each_non_tag_error_in_order_bool=true
git_log_percent_g_question_returns_N_and_exit_0_unlike_verify_commit_exit_1_bool=true
rev_parse_verify_ref_tag_type_guard_accepts_annotated_tag_and_rejects_lightweight_with_128_bool=true
rev_parse_brace_commit_peel_resolves_both_tag_kinds_to_same_target_commit_sha_bool=true
for_each_ref_objecttype_atom_cleanly_separates_tag_objects_from_direct_commit_refs_bool=true
scripted_objecttype_prefilter_verifies_only_annotated_tags_and_counts_2_errors_bool=true
cat_file_tag_raw_object_header_points_to_target_commit_with_type_tag_and_message_bool=true
passing_tag_object_sha_to_verify_commit_reports_type_error_while_commit_sha_is_silent_bool=true
```

前三条彻底摸清批量 `verify-tag` 的输出契约：`verify_tag_on_two_unsigned_annotated_tags_emits_two_error_lines_not_short_circuit_bool`（对应键 `verify_tag_on_two_unsigned_annotated_tags_emits_two_error_lines_not_short_circuit_bool=true`）传两个未签名附注标签 `v_a1 v_a2`，stderr 精确得到两行 `'error: no signature found'` 而 stdout 为空、退出码 1——**它不会遇到第一个失败就退出，而是把所有参数都验完再汇总返回失败码**。`verify_tag_mixed_failures_preserve_exact_argument_order_in_stderr_lines_bool=true` 传入顺序为「附注 `v_a1`、轻量 `v_l1`、附注 `v_a2`」，stderr 三行精确按这个输入顺序依次是 `no signature found`、`v_l1 ... non-tag object of type commit.`、`no signature found`——因此如果参数顺序固定，可以**按行下标把每条 stderr 错误精确对应回第几个输入参数**（但仅建议对无空格标签名且错误格式稳定的 Git 版本这样映射，更稳妥仍是逐条校验）。`verify_tag_multiple_lightweight_tags_reports_each_non_tag_error_in_order_bool=true` 同样验证两个轻量标签产生两行各自带标签名的非 tag 对象错误，一一对应。

第 4~7 行给出替代性检查与类型门禁工具：`git_log_percent_g_question_returns_N_and_exit_0_unlike_verify_commit_exit_1_bool`（对应键 `git_log_percent_g_question_returns_N_and_exit_0_unlike_verify_commit_exit_1_bool=true`）明确对比：`git log -1 --format=%G?` 对未签名提交退出码为 **0**、输出精确为 `'N\n'`（`N` 代表 No signature），`%G?/%GS` 输出 `'N/\n'`（签名者 `%GS` 为空字符串），而同一场景 `verify-commit` 退出码为 **1**。`rev_parse_verify_ref_tag_type_guard_accepts_annotated_tag_and_rejects_lightweight_with_128_bool`（对应键 `rev_parse_verify_ref_tag_type_guard_accepts_annotated_tag_and_rejects_lightweight_with_128_bool=true`）展示 `git rev-parse --verify 'refs/tags/xxx^{tag}'` 的威力：附注标签返回退出码 0 和标准输出里的标签对象 SHA（与 `rev-parse v_a1` 完全一致）；轻量标签返回退出码 **128**（注意不是 1！）且 stderr 含 `expected tag type`——所以在 `set -e` 脚本里它能直接拦下轻量标签并中止。`rev_parse_brace_commit_peel_resolves_both_tag_kinds_to_same_target_commit_sha_bool=true` 则确认 `'...^{commit}'` 后缀对附注和轻量两种标签都返回同一个目标提交 SHA `c1` 且退出码 0（如果你真正想验的是「这个标签最终指向的提交有没有签名」，应当先 `^{commit}` 取出提交 SHA 再喂给 `verify-commit`，而不是喂标签名给 `verify-tag`）。`for_each_ref_objecttype_atom_cleanly_separates_tag_objects_from_direct_commit_refs_bool=true` 验证 `for-each-ref` 输出四行按字典序排列且 `objecttype` 字段精确标出前两行是 `tag`、后两行（轻量标签）是 `commit`。

最后三条把整套方法整合成实战模式：`scripted_objecttype_prefilter_verifies_only_annotated_tags_and_counts_2_errors_bool=true` 调用本文附带的 `audit_tags_batch` 函数——它先用 `for-each-ref` 分出 2 个附注标签和 2 个轻量标签，只对那 2 个附注标签发起**一次**批量 `git verify-tag`，结果返回精确为 `n_ann` 设为 `2`、`n_light` 设为 `2`、`rc` 设为 `1`、stdout 为空且 stderr 恰好 2 行 `no signature found`。这样轻量标签不会混进验签失败噪音里，你可以单独向发布者提示「这两个是轻量标签，按发布规范需重打附注签名标签」。`cat_file_tag_raw_object_header_points_to_target_commit_with_type_tag_and_message_bool=true` 用 `cat-file tag` 读取原始标签对象逐行验证：第 1 行 `object <目标提交SHA>`、第 2 行 `type commit`、第 3 行 `tag v_a1`、末行是标签说明 `msg a1`（便于理解带签名标签只是在这个文本末尾追加了 `-----BEGIN PGP SIGNATURE-----` 块）。最后 `passing_tag_object_sha_to_verify_commit_reports_type_error_while_commit_sha_is_silent_bool`（对应键 `passing_tag_object_sha_to_verify_commit_reports_type_error_while_commit_sha_is_silent_bool=true`）证明不仅标签名会被 `verify-commit` 拒，直接传附注标签对象的 **40 位 SHA** 也会触发 `cannot verify a non-commit object of type tag.` 错误；而传目标提交 SHA 则走静默 `rc` 设为 `1`、stderr 为空的路径——两种失败原因的 stderr 特征截然不同。

## 注意事项与适用边界

- 本文所有未签名场景均不调用外部 GPG 程序，因此结果完全确定；真正配置了签名密钥时，`verify-tag`/`verify-commit` 会调用 GPG（或 `gpg.program` 指定程序）验签，耗时、外部报错文本和信任级别（`%G?` 的 `G`/`U` 等区分）取决于本机密钥环配置。
- `verify-tag`/`verify-commit` 的退出码 1 是统称失败码（未签名、签名损坏、密钥不可信到判失败等具体含义需看 stderr 或 GPG 输出区分），而 ref 不存在的 `rev-parse` 门禁常返回 128。
- 如果你验的是「标签指向的提交签名」而不是「标签对象签名」，必须先剥壳（`git rev-parse '<ref>^{commit}'`）再调 `verify-commit`，两条路径验证的密码学对象不同。
- 即使提交或标签有有效 GPG 签名（`%G?` 为 `G`），也只代表某个私钥签名过；是否信任该密钥属于哪个人或哪个发布机器人，需要额外用允许的密钥指纹白名单（比对 `%GK` 指纹字段或配置 `allowedSignersFile` 配合 `ssh` 签名格式校验）来约束。

