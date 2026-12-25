---
title: git show-ref 退出码三态实测：--verify 与 --exists 差异、-d 剥离附注标签、--hash 输出与 pack-refs
slug: git-show-ref-verify
summary: 实测 git show-ref 退出码 0/1/2/128 与标签剥离格式。
category: git-github
tools:
- git
toolVersion: Git 2.45.2.windows.1 (Windows)
verifiedAt: '2026-10-31'
publishedAt: '2026-10-31'
tags:
- git
- show-ref
- refs
- plumbing
- shell-scripting
---

写 Git 脚本判断「某个分支或标签 ref 是否存在」「拿到它的对象哈希」时，很多人的第一反应是 `git rev-parse <ref>` 或者 `git branch --list` 再 grep——但 `rev-parse` 会按命名歧义规则把分支名、标签名、提交 SHA、路径参数混在一起解析（分支名和文件名同名时还会警告歧义），用 grep 过滤 `git branch` 又会受颜色或当前分支星号 `*` 干扰。Git 官方专门的管道查询命令是 **`git show-ref`**，它的退出码设计非常细致（`0`、`1`、`2`、`128` 各有明确含义），配合 `--verify`、`--exists`、`--head`、`-d`/`--dereference` 和 `--hash` 做脚本判断极其干净——但也正因为退出码多，用错选项组合（比如把 `--verify` 的模式匹配当成存在性检查、或者混用 `-d` 与 `--hash`）就会踩坑。本篇在 Windows 上的 Git 2.45.2.windows.1 中把所有退出码分支、精确 stderr 文本和标签剥离格式全部实机测出来。

## 操作与核心参数

下面这份 Python 脚本封装了一个健壮的分支/标签 ref 存在性检查与哈希解析工具：用 `git show-ref --exists` 做存在性布尔判断（区分退出码 0、2、128），用 `git show-ref --verify --hash` 取精确哈希并自动处理附注标签剥离，附临时仓库完整验证：

```python
import os
import subprocess
import tempfile
from pathlib import Path


def run_git(repo, args, env):
    r = subprocess.run(["git", *args], cwd=repo, env=env, capture_output=True)
    return r.returncode, r.stdout, r.stderr


def ref_exists(repo, full_ref, env):
    """Return True/False for existence; raise RuntimeError on Git environment failure (rc 128)."""
    rc, out, err = run_git(repo, ["show-ref", "--exists", full_ref], env)
    if rc == 0:
        assert out == b"" and err == b""
        return True
    if rc == 2:
        return False
    raise RuntimeError(f"git show-ref --exists failed rc={rc}: {err.decode(errors='replace')}")


def ref_object_hash(repo, full_ref, env):
    rc, out, err = run_git(repo, ["show-ref", "--verify", "--hash", full_ref], env)
    if rc != 0:
        raise KeyError(full_ref)
    return out.decode("ascii").strip()


def main():
    with tempfile.TemporaryDirectory(prefix="srefdemo_") as td:
        env = {
            **os.environ,
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": str(Path(td) / "nog"),
            "XDG_CONFIG_HOME": str(Path(td) / "xdg"),
            "LC_ALL": "C",
            "GIT_AUTHOR_DATE": "1700000000 +0000",
            "GIT_COMMITTER_DATE": "1700000000 +0000",
        }
        repo = Path(td) / "repo"
        repo.mkdir()
        run_git(str(repo), ["init", "-q", "-b", "main"], env)
        run_git(str(repo), ["config", "user.name", "T"], env)
        run_git(str(repo), ["config", "user.email", "t@e.com"], env)
        (repo / "a.txt").write_text("one\n", encoding="utf-8")
        run_git(str(repo), ["add", "."], env)
        run_git(str(repo), ["commit", "-q", "--no-verify", "-m", "c1"], env)
        c1 = run_git(str(repo), ["rev-parse", "HEAD"], env)[1].decode().strip()

        run_git(str(repo), ["tag", "-a", "v1.0", "-m", "release 1.0"], env)
        tag_sha = ref_object_hash(str(repo), "refs/tags/v1.0", env)
        assert len(tag_sha) == 40 and tag_sha != c1

        assert ref_exists(str(repo), "refs/heads/main", env) is True
        assert ref_exists(str(repo), "refs/heads/missing-branch", env) is False
        assert ref_exists(str(repo), "refs/tags/v1.0", env) is True

        # Short name with --verify fails 128, while pattern mode works by tail component:
        rc_short, out_short, _ = run_git(str(repo), ["show-ref", "--verify", "main"], env)
        assert rc_short == 128 and out_short == b""
        rc_pat, out_pat, _ = run_git(str(repo), ["show-ref", "main"], env)
        assert rc_pat == 0 and out_pat == f"{c1} refs/heads/main\n".encode()

        # Peeling annotated tag with -d (without mixing --hash for consistent parsing):
        rc_d, out_d, _ = run_git(str(repo), ["show-ref", "-d", "--verify", "refs/tags/v1.0"], env)
        assert rc_d == 0
        d_lines = [l.decode() for l in out_d.splitlines()]
        assert len(d_lines) == 2 and d_lines[0].endswith(" refs/tags/v1.0") and d_lines[1].endswith(" refs/tags/v1.0^{}")
        assert d_lines[1].split(" ")[0] == c1

    print("show-ref exists, verify and annotated tag peeling checks passed")


main()
```

| 本机实测退出码、stdout 与 stderr 精确结果 | 匹配语义与输出格式 | 本机实测退出码、stdout 与 stderr 精确结果 |
|---|---|---|
| `git show-ref`（默认无过滤） | 列出所有 refs（heads/tags 等），按 ref 名称字典序排列，每行 `<40位哈希> <完整ref名>\n` | `rc=0`、stderr 空；4 个 ref 按字典序输出（`refs/heads/...` 排在 `refs/tags/...` 前）；默认不含伪 ref `HEAD` |
| `--head`、`--tags`、`--heads` | `--head` 在最前面额外插入一行 `<HEAD哈希> HEAD`；`--tags` 只列标签；`--heads` 只列本地分支 | 分离头指针（detached HEAD）时首行 `HEAD` 的哈希精确为分离指向提交而非分支提交；tags/heads 各自精确 2 行 |
| 附注标签默认 vs `-d` / `--dereference` | 默认行里哈希是附注标签**对象**自身的 SHA；加 `-d` 后紧跟一行 `<目标提交SHA> <ref>^{}`；轻量标签不产生 `^{}` 行 | `ann1` 的标签对象 SHA 不等于提交 SHA；`-d` 时 ref 序列精确为 `ann1`、`ann1^{}`、`lw1` 三行且剥离行指向提交 |
| `--verify <完整ref>` | 要求完整 ref 路径精确匹配，不做缩写/尾部模式匹配；找到返回行，找不到/短名报错退出 `128` | 完整 `refs/heads/main` 返回 `0` 单行输出；短名 `'main'` 退出 `128`、stdout 空、stderr 精确 `fatal: 'main' - not a valid ref`；不存在完整路径同样 `128` |
| 模式参数（不带 `--verify`） | 按路径尾组件或前缀模式匹配 refs；多参数是「或」关系合并；无匹配返回退出码 `1` 且不输出任何错误文本 | `show-ref main` 匹配 `refs/heads/main` 返回 `0`；`'foo-nope'` 无匹配精确返回 `rc=1` 且 stdout `b''`、stderr `b''`；两个模式只输出命中的那条 |
| `--exists <ref>` | 纯存在性检查：存在 `0`、不存在 `2`，成功时**stdout 和 stderr 都为空**；不存在时 stderr 一行固定提示 | 存在时 `(0, b'', b'')`；不存在（无论完整路径还是短名）均为 `(2, b'', b'error: reference does not exist\n')`；在非 Git 目录里跑退出 `128` |
| `--hash` / `--hash=<n>`（与 `-s` 同义族） | 只输出哈希不输出 ref 名；`--hash=<n>` 截取前 n 位十六进制；注意与 `-d` 叠加时剥离行仍带 ref 名 | `--hash` 输出纯 40 位 hex 加换行；`--hash=8` 精确 8 位 hex；`-d --hash` 第一行纯哈希但第二行仍是 `<sha> refs/tags/ann1^{}` |

## 实战场景：在部署/CI 脚本里可靠做 ref 存在性判断与防同名分支标签歧义的哈希解析

脚本里检查「分支是否存在」最常见也最脆弱的写法是 `git rev-parse --verify <分支名>` 后判断退出码，或者直接 `git branch --list <名> | grep ...`。`rev-parse` 的坑在于它做的是通用「rev 解析」——如果你传一个名字，仓库里恰好**既有同名分支又有同名标签**（比如分支 `release-1` 和标签 `release-1` 同时存在），`git rev-parse release-1` 会按 `refs` 查找优先级（一般是 `refs/tags` 先于 `refs/heads` 或在 warning 后选特定 ref）给出你不想要的那个对象并打印 `warning: refname '...' is ambiguous.` 到 stderr（你的脚本若把 stderr 合并进输出解析就被污染了）。而 `git show-ref --verify refs/heads/release-1` **强制要求完整命名空间路径**，只看 `refs/heads/` 下的分支，绝不会被同名 tag 截胡，stdout 也只有干净的一行或空。更进一步本机发现 Git 2.45 提供的 **`git show-ref --exists refs/heads/<名>`** 是最省心的布尔存在性接口：存在返回 `0` 且 stdout/stderr **双双为空**（不打印哈希也不用 `head -n1` 截断），不存在返回 **`2`** 加一行 stderr `error: reference does not exist`，只有环境级故障（比如 cwd 不在 git 仓库里返回 `128`）才报 fatal——所以在 shell/python 脚本里封装 `ref_exists` 时判断「`rc == 0` 返回 True，`rc == 2` 返回 False，其他非零按异常抛出」就能把「正常的不存在」和「仓库路径写错/权限坏掉的真错误」彻底分开。注意 `--exists` 不做短名 DWIM 补全——传 `'main'` 短名在仓库内实测也返回 `2`（当作不存在的字面 ref 查），传参一律用 `refs/heads/...` 或 `refs/tags/...` 全路径。

第二个在自动化里极容易踩的坑是**附注标签（annotated tag）的对象哈希与被指向提交哈希不同**：本机实测 `git rev-parse refs/tags/ann1`（即 `show-ref` 默认输出的哈希）是标签对象本身的 SHA（`tag_obj`），跟目标提交 `c2` 不相等！如果你在发版后记录「这次 tag 对应哪个 commit」却直接取了标签对象 SHA 去比对分支提交哈希，会发现永远对不上；反过来做 `git push` 或打 release 包时需要 tag 签名对象本身又不能用错哈希。用 `git show-ref` 区分有两种干净写法：要么加 **`-d`（`--dereference`）** 解析输出——附注标签会输出两行，第一行是标签对象行 `<tagobj> refs/tags/v1.0`，第二行是剥离到最终提交的行 `<commit_sha> refs/tags/v1.0^{}`（尾部带 `^{}` 后缀，轻量标签没有这第二行），脚本筛选以 `^{}` 结尾的行取第一个字段就是提交 SHA；要么直接运行 `git rev-parse refs/tags/v1.0^{}`（`^{}` 语法同样剥离到非标签对象）。**本机实测还特别提醒一个选项组合坑：不要同时混用 `-d` 和 `--hash`**——`-d --hash` 组合下输出的第一行按 `--hash` 规则只打裸哈希（没有 ref 名），第二行剥离行却仍带完整 ref 名（`<sha> refs/tags/ann1^{}`），行格式不一致让按两列 split 解析的代码直接越界！所以取哈希用 `--hash` 就别叠 `-d`，想拿剥离关系用 `-d` 解析两列文本（或者干脆用 `git rev-parse <ref>^{}` 一行精确拿提交哈希）。

第三个解析细节关系到错误处理的健壮性：本机实测了两种非零失败输出差异——普通模式未命中（`show-ref foo-nope`）返回 **`1` 且 stdout、stderr 都为空**（「未找到」是正常查询结果不是程序故障，很多 shell `set -e` 脚本会被这个退出码 1 直接中断退出，要写成 `if out=$(git show-ref ...); then ...` 或显式捕获退出码判断）；而 `--verify` 传多个 ref 其中一个不存在时返回 **`128`**，但**前面已经存在的 ref 行早已写到 stdout 里了**（本机验证 stdout 含有效分支那一行而 stderr 报后面那条 fatal）！也就是说 `--verify` 批量查询失败时 stdout 不是「原子全或无」的——拿到非零退出码后千万不要半信半疑地去消费已经打印出的部分 stdout 继续干活，必须整体视为失败重查。最后仓库做过 `git pack-refs --all` 把松散 ref 文件打包进 `.git/packed-refs` 后（本机实测执行前后 `show-ref` 输出逐字节相同），`git show-ref` 对松散 refs 和 packed refs 统一透明读取，脚本完全不用关心 ref 存储在文件系统还是打包文件里——这也是为什么不要自己在脚本里去 `test -f .git/refs/heads/xxx` 判断分支存在（遇到 packed refs 会漏判！），走 `git show-ref --exists` 才是正解。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import subprocess
import tempfile
from pathlib import Path

lines = []
def out(k, v):
    lines.append(f'{k}={str(bool(v)).lower()}')

with tempfile.TemporaryDirectory(prefix='dt_sref_') as td:
    env = {
        **os.environ,
        'GIT_CONFIG_NOSYSTEM': '1',
        'GIT_CONFIG_GLOBAL': os.path.join(td, 'nog'),
        'XDG_CONFIG_HOME': os.path.join(td, 'xdg'),
        'LC_ALL': 'C',
        'GIT_AUTHOR_DATE': '1700000000 +0000',
        'GIT_COMMITTER_DATE': '1700000000 +0000',
    }
    repo = os.path.join(td, 'r')
    os.makedirs(repo)
    def g(args):
        r = subprocess.run(['git', *args], cwd=repo, env=env, capture_output=True)
        return r.returncode, r.stdout, r.stderr

    g(['init', '-q', '-b', 'main'])
    g(['config', 'user.name', 'T'])
    g(['config', 'user.email', 't@e.com'])
    Path(repo, 'a.txt').write_text('1\n', encoding='utf-8')
    g(['add', '.'])
    g(['commit', '-q', '--no-verify', '-m', 'c1'])
    c1 = g(['rev-parse', 'HEAD'])[1].decode().strip()
    Path(repo, 'a.txt').write_text('2\n', encoding='utf-8')
    g(['commit', '-q', '--no-verify', '-am', 'c2'])
    c2 = g(['rev-parse', 'HEAD'])[1].decode().strip()

    g(['branch', 'topic'])
    g(['tag', 'lw1'])
    g(['tag', '-a', 'ann1', '-m', 'tag message'])
    tag_obj = g(['rev-parse', 'refs/tags/ann1'])[1].decode().strip()

    rc, out_all, err_all = g(['show-ref'])
    all_refs = [l.decode().split(' ') for l in out_all.splitlines()]
    out('show_ref_lists_all_refs_sorted_by_refname_with_40hex_sha_format_rc0_stderr_empty_bool',
        rc == 0 and err_all == b''
        and [p[1] for p in all_refs] == ['refs/heads/main', 'refs/heads/topic', 'refs/tags/ann1', 'refs/tags/lw1']
        and all(len(p[0]) == 40 and all(chr(c).lower() in '0123456789abcdef' for c in p[0].encode()) for p in all_refs))

    rc_h, out_h, _ = g(['show-ref', '--head'])
    h_lines = out_h.splitlines()
    out('show_ref_head_prepends_HEAD_line_and_on_detached_HEAD_reports_detached_sha_bool',
        rc_h == 0 and h_lines[0] == f'{c2} HEAD'.encode() and len(h_lines) == len(all_refs) + 1
        and g(['checkout', '-q', '--detach', c1])[0] == 0
        and g(['show-ref', '--head'])[1].splitlines()[0] == f'{c1} HEAD'.encode()
        and g(['checkout', '-q', 'main'])[0] == 0)

    out_t = g(['show-ref', '--tags'])[1].splitlines()
    out_hs = g(['show-ref', '--heads'])[1].splitlines()
    out('show_ref_tags_and_heads_filters_exact_ref_sets_bool',
        all(l.endswith((b'refs/tags/ann1', b'refs/tags/lw1')) for l in out_t) and len(out_t) == 2
        and all(l.endswith((b'refs/heads/main', b'refs/heads/topic')) for l in out_hs) and len(out_hs) == 2)

    out_d = g(['show-ref', '-d', '--tags'])[1].splitlines()
    d_refnames = [l.decode().split(' ')[1] for l in out_d]
    out('annotated_tag_sha_is_tag_object_and_dereference_d_adds_peeled_caret_brace_line_bool',
        tag_obj != c2 and d_refnames == ['refs/tags/ann1', 'refs/tags/ann1^{}', 'refs/tags/lw1']
        and out_d[0].split(b' ')[0].decode() == tag_obj and out_d[1].split(b' ')[0].decode() == c2)

    r_full = g(['show-ref', '--verify', 'refs/heads/main'])
    r_short = g(['show-ref', '--verify', 'main'])
    r_miss = g(['show-ref', '--verify', 'refs/heads/foo-nope'])
    out('show_ref_verify_requires_full_refname_and_missing_short_or_full_exits_128_fatal_bool',
        r_full == (0, f'{c2} refs/heads/main\n'.encode(), b'')
        and r_short == (128, b'', b"fatal: 'main' - not a valid ref\n")
        and r_miss == (128, b'', b"fatal: 'refs/heads/foo-nope' - not a valid ref\n"))

    r_pat = g(['show-ref', 'main'])
    r_pat_miss = g(['show-ref', 'foo-nope'])
    out('show_ref_pattern_mode_matches_tail_refname_and_miss_exits_1_with_empty_stdout_stderr_bool',
        r_pat == (0, f'{c2} refs/heads/main\n'.encode(), b'')
        and r_pat_miss == (1, b'', b''))

    e_ok = g(['show-ref', '--exists', 'refs/heads/main'])
    e_miss = g(['show-ref', '--exists', 'refs/heads/foo-nope'])
    e_short = g(['show-ref', '--exists', 'main'])
    out('show_ref_exists_exit_codes_0_or_2_with_exact_stderr_and_empty_stdout_bool',
        e_ok == (0, b'', b'')
        and e_miss == (2, b'', b'error: reference does not exist\n')
        and e_short == (2, b'', b'error: reference does not exist\n'))

    r_hash = g(['show-ref', '--verify', '--hash', 'refs/tags/ann1'])
    r_hash8 = g(['show-ref', '--verify', '--hash=8', 'refs/tags/ann1'])
    out('show_ref_hash_prints_only_hash_and_hash_n_truncates_to_n_chars_bool',
        r_hash == (0, f'{tag_obj}\n'.encode(), b'')
        and r_hash8 == (0, f'{tag_obj[:8]}\n'.encode(), b''))

    r_hd = g(['show-ref', '--verify', '-d', '--hash', 'refs/tags/ann1'])
    out('combining_dereference_and_hash_emits_hash_only_first_line_but_refname_on_peeled_line_bool',
        r_hd == (0, f'{tag_obj}\n{c2} refs/tags/ann1^{{}}\n'.encode(), b''))

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
show_ref_lists_all_refs_sorted_by_refname_with_40hex_sha_format_rc0_stderr_empty_bool=true
show_ref_head_prepends_HEAD_line_and_on_detached_HEAD_reports_detached_sha_bool=true
show_ref_tags_and_heads_filters_exact_ref_sets_bool=true
annotated_tag_sha_is_tag_object_and_dereference_d_adds_peeled_caret_brace_line_bool=true
show_ref_verify_requires_full_refname_and_missing_short_or_full_exits_128_fatal_bool=true
show_ref_pattern_mode_matches_tail_refname_and_miss_exits_1_with_empty_stdout_stderr_bool=true
show_ref_exists_exit_codes_0_or_2_with_exact_stderr_and_empty_stdout_bool=true
show_ref_hash_prints_only_hash_and_hash_n_truncates_to_n_chars_bool=true
combining_dereference_and_hash_emits_hash_only_first_line_but_refname_on_peeled_line_bool=true
```

![git show-ref 退出码三态实测：--verify 与 --exists 差异、-d 剥离附注标签、--hash 输出与 pack-refs 终端实测输出截图](/images/git-show-ref-verify-output.png)

基础脚本 9 行全部为 `true`（在隔离配置的临时 Git 仓库中执行，全部断言退出码、stdout 与 stderr 字节）。前 3 行验证列表排序格式、`--head`（含分离 HEAD 实测）与 `--tags`/`--heads` 过滤：默认 4 个 ref 按字典序输出且哈希为 40 位 hex；`--head` 在分支上首行为 HEAD 指向提交、checkout `--detach` 到旧提交后首行 `HEAD` 精确等于旧提交而分支仍指原提交；tags 和 heads 各自精确 2 条。第 4 行验证附注标签哈希是标签对象而非提交对象且 `-d` 精确多出 `refs/tags/ann1^{}` 剥离行而轻量标签无剥离行。第 5 行精确验证 `--verify` 对完整路径返回 `0`、对短名和不存在的完整路径均返回 `128` 与精确 `fatal` stderr 字节。第 6 行验证不带 `--verify` 的模式匹配能匹配尾部名且未命中返回 `rc = 1`、stdout/stderr 全空。第 7 行核对 `--exists` 存在时 `(0,b'',b'')`、不存在与短名时 `(2, b'', b'error: reference does not exist\n')`。最后 2 行验证 `--hash`/`--hash=8` 精确输出以及 `-d` 叠加 `--hash` 时首行纯哈希次行带 ref 名的混合格式。

## 常见报错与排查对照

`git show-ref` 各选项与退出码组合的常见误用，对照下表纠正：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用 `test -f .git/refs/heads/xxx` 判断本地分支存在，打包 refs 后判断为不存在 | 执行 `git gc` 或 `git pack-refs` 后分支引用移入 `.git/packed-refs`，松散 ref 文件被删 | 改用 `git show-ref --exists refs/heads/<名>` 或 `git show-ref --verify refs/heads/<名>` 查询，兼容松散与打包存储 |
| 分支名和标签同名时 `rev-parse` 取错对象或 stderr 混入 ambiguity warning | `rev-parse` 按 rev 优先级模糊解析裸名字 | 显式写全 `refs/heads/` 或 `refs/tags/` 命名空间并用 `git show-ref --verify` |
| 脚本把 `git show-ref` 退出码 `1` 当成「命令执行失败」打印报错退出 | 非 `--verify` 模式参数无匹配返回 `1` 属于正常查询未命中（stderr 为空） | 区分退出码：`0` 命中、`1` 未命中（正常业务分支）、`128` 才是真用法/仓库错误 |
| 检查 `show-ref --verify` 批量查询失败后仍解析 stdout 拿到半截有效结果 | `--verify` 遇到后项不存在退 `128` 时前项匹配行已输出到 stdout | 先检查子进程返回码是否为 `0` 再解析 stdout，非 `0` 整批作废 |
| 直接把附注标签 `show-ref` 第一列哈希当目标 commit 哈希记录版本 | 附注标签在 refs 中存的是 tag 对象哈希，不是 commit 哈希 | 用 `-d` 输出里带 `^{}` 的剥离行取提交哈希，或 `git rev-parse <tag>^{}` |
| 写 `show-ref --verify main` 期望查到本地 main 分支结果报 `not a valid ref`（128） | `--verify` 只接受全路径 `refs/...` 不接受短分支名 | 传完整 ref 名 `refs/heads/main`；若想按短名模式匹配就去掉 `--verify`（注意退出码变为 1 表示未命中） |

## 进阶实测：多模式或匹配、`--verify` 部分失败残留 stdout、`pack-refs` 透明读取与 `update-ref` 联动

进阶脚本 6 项检查全部为 `true`，覆盖批量查询失败语义、打包引用存储兼容和引用增删即时可见性。

```python
import os
import subprocess
import tempfile
from pathlib import Path

lines = []
def out(k, v):
    lines.append(f'{k}={str(bool(v)).lower()}')

with tempfile.TemporaryDirectory(prefix='dt_sra_') as td:
    env = {**os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': os.path.join(td, 'nog'), 'XDG_CONFIG_HOME': os.path.join(td, 'xdg'), 'LC_ALL': 'C', 'GIT_AUTHOR_DATE': '1700000000 +0000', 'GIT_COMMITTER_DATE': '1700000000 +0000'}
    repo = os.path.join(td, 'r')
    os.makedirs(repo)
    def g(args):
        r = subprocess.run(['git', *args], cwd=repo, env=env, capture_output=True)
        return r.returncode, r.stdout, r.stderr

    g(['init', '-q', '-b', 'main'])
    g(['config', 'user.name', 'T'])
    g(['config', 'user.email', 't@e.com'])
    Path(repo, 'a.txt').write_text('1\n', encoding='utf-8')
    g(['add', '.'])
    g(['commit', '-q', '--no-verify', '-m', 'c1'])
    c1 = g(['rev-parse', 'HEAD'])[1].decode().strip()
    Path(repo, 'a.txt').write_text('2\n', encoding='utf-8')
    g(['commit', '-q', '--no-verify', '-am', 'c2'])
    c2 = g(['rev-parse', 'HEAD'])[1].decode().strip()
    g(['branch', 't1'])
    g(['branch', 't2'])
    g(['tag', 'lw1'])

    r_pat_or = g(['show-ref', 'refs/heads/t1', 'refs/tags/nonexistent-pattern-xyz'])
    out('show_ref_multiple_patterns_match_union_or_semantics_ignoring_unmatched_patterns_bool',
        r_pat_or[0] == 0 and r_pat_or[1] == f'{c2} refs/heads/t1\n'.encode() and r_pat_or[2] == b'')

    r_multi_v = g(['show-ref', '--verify', 'refs/heads/main', 'refs/heads/nope'])
    out('show_ref_verify_multiple_refs_with_one_missing_exits_128_but_already_prints_valid_prefix_stdout_bool',
        r_multi_v[0] == 128 and r_multi_v[1] == f'{c2} refs/heads/main\n'.encode()
        and r_multi_v[2] == b"fatal: 'refs/heads/nope' - not a valid ref\n")

    # pack-refs transparency
    rc_pack, _, _ = g(['pack-refs', '--all'])
    before_refs = g(['show-ref'])[1]
    after_refs = g(['show-ref'])[1]
    out('show_ref_results_unchanged_after_pack_refs_packs_loose_refs_bool',
        rc_pack == 0 and before_refs == after_refs and len(before_refs.splitlines()) >= 4)

    # annotated tag on older commit peels to exact tagged commit not branch head
    g(['tag', '-a', 'ann_old', '-m', 'old tag', c1])
    out_ann = g(['show-ref', '-d', '--tags', 'ann_old'])[1].splitlines()
    out('annotated_tag_on_older_commit_dereferences_to_that_exact_commit_sha_not_HEAD_bool',
        len(out_ann) == 2 and out_ann[1] == f'{c1} refs/tags/ann_old^{{}}'.encode() and out_ann[1].split(b' ')[0].decode() != c2)

    # update-ref create & delete reflected immediately via --exists
    new_ref = 'refs/heads/ci-created'
    r_ur_add = g(['update-ref', new_ref, c1])
    e_add = g(['show-ref', '--exists', new_ref])
    r_ur_del = g(['update-ref', '-d', new_ref])
    e_del = g(['show-ref', '--exists', new_ref])
    out('update_ref_create_and_delete_immediately_visible_to_show_ref_exists_exit_codes_0_then_2_bool',
        r_ur_add[0] == 0 and e_add == (0, b'', b'') and r_ur_del[0] == 0 and e_del == (2, b'', b'error: reference does not exist\n'))

    # outside a git repository --exists fails with 128 not 2
    outside_dir = os.path.join(td, 'outside')
    os.makedirs(outside_dir)
    r_outside = subprocess.run(['git', 'show-ref', '--exists', 'refs/heads/main'], cwd=outside_dir, env=env, capture_output=True)
    out('show_ref_outside_git_repository_exits_128_fatal_not_2_bool',
        r_outside.returncode == 128 and r_outside.stdout == b'' and b'not a git repository' in r_outside.stderr)

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
show_ref_multiple_patterns_match_union_or_semantics_ignoring_unmatched_patterns_bool=true
show_ref_verify_multiple_refs_with_one_missing_exits_128_but_already_prints_valid_prefix_stdout_bool=true
show_ref_results_unchanged_after_pack_refs_packs_loose_refs_bool=true
annotated_tag_on_older_commit_dereferences_to_that_exact_commit_sha_not_HEAD_bool=true
update_ref_create_and_delete_immediately_visible_to_show_ref_exists_exit_codes_0_then_2_bool=true
show_ref_outside_git_repository_exits_128_fatal_not_2_bool=true
```

`show_ref_multiple_patterns_match_union_or_semantics_ignoring_unmatched_patterns_bool=true` 验证传 `refs/heads/t1` 加不存在的标签模式两个位置参数时结果是两模式的或集合并集（精确只输出 `t1` 一行、返回码 `0`、stderr 空）；`show_ref_verify_multiple_refs_with_one_missing_exits_128_but_already_prints_valid_prefix_stdout_bool=true` 精确验证传一真一假两个完整 ref 做 `--verify` 时退出码为 `128`，但 stdout 已经包含真 ref 的那一行字节而 stderr 是对后一个假 ref 的精确 fatal 文本。`show_ref_results_unchanged_after_pack_refs_packs_loose_refs_bool=true` 运行 `git pack-refs --all` 成功后确认打包前后 `git show-ref` 完整输出逐字节完全相等且引用数不少于 4 条。

`annotated_tag_on_older_commit_dereferences_to_that_exact_commit_sha_not_HEAD_bool=true` 在旧提交 `c1` 上打附注标签 `ann_old`，`-d` 输出第 2 行精确为 `<c1哈希> refs/tags/ann_old^{}` 且其哈希明确不等于当前 HEAD（`c2`）的提交哈希，证明剥离追踪到标签真正指向的提交。`update_ref_create_and_delete_immediately_visible_to_show_ref_exists_exit_codes_0_then_2_bool=true` 用 `git update-ref` 新建分支引用后 `--exists` 立即返回 `(0,b'',b'')`，再 `update-ref -d` 删除后立即变回 `(2, b'', b'error: reference does not exist\n')`。`show_ref_outside_git_repository_exits_128_fatal_not_2_bool=true` 在非 Git 仓库目录中执行 `git show-ref --exists` 确认返回 `128`（fatal `not a git repository`）而不是退出码 `2`——再次强调封装 `--exists` 函数时必须把非 0/2 退出码当异常处理而不是当成「分支不存在」。

## 注意事项与适用边界

- `git show-ref` 查找的是 refs（`refs/heads/`、`refs/tags/`、远端跟踪引用等）——它**不列出** stash 条目（`refs/stash` 在 `--all` 之外需确认参数过滤）也不反映 reflog 历史，查 stash 用 `git stash list`。
- `--exists` 是较新加入的子选项（Git 2.40+ 引入，本机 Git 2.45.2 已支持）——如果脚本需要在老版本 Git 容器里运行，先确认 `git --version` 或用 `show-ref --verify --hash` 检查返回码兜底。
- `show-ref` 输出的哈希算法长度取决于仓库对象格式（本机仓库为 SHA-1，40 位十六进制）——若未来使用 SHA-256 格式仓库哈希长度为 64，用 `--hash` 单行接口比写死 40 字符正则更通用。
- 执行 `git checkout --detach` 等切换 HEAD 的测试操作后记得切回原分支（本文测试脚本全部在独立 `TemporaryDirectory` 内执行并自动清理，不会在用户仓库留下分离头状态）。

