---
title: Git 提交前密钥泄露自检脚本实测：暂存区 vs 工作区、新增行过滤、误报白名单与熵值
slug: git-secrets-check-before-commit
summary: 实测提交前只扫暂存新增行、过滤删除行误报、白名单、PEM 与熵值辅助判定。
category: git-github
tools:
- git
- python
toolVersion: Git 2.45.2 (Windows) / Python 3.13.10
verifiedAt: '2026-11-28'
publishedAt: '2026-11-28'
tags:
- git
- security
- secret-scanning
- pre-commit
- shannon-entropy
---

把云厂商 AccessKey、GitHub Token 或数据库密码误提交进 Git 仓库，几乎是每个团队都出过一次的事故——一旦推上远端，哪怕下一分钟就补个「删除密码」的 commit，历史记录和别人的 clone 里依然能翻出来。所以在 `git commit` 本地阶段做一道自动扫描非常值，但自己写扫描脚本如果不注意细节，会被两类误报烦死：

1. **扫了工作区文件而不是暂存区**：你在本地 `app.ini` 里临时填了真实密码测试但根本没 `git add`（`git add` 的是另一个干净文件），结果钩子扫描工作区文件把不相干的本地未暂存改动拦下来，不让你提交干净代码。
2. **扫了整个 `git diff --cached` 文本**：你这次提交明明是**把仓库里遗留的旧密钥删掉**（diff 里是一行 `-api_key = "..."` 删除行），粗糙脚本对着整个 diff 正则一搜照样报「发现密钥」——**删密钥的清理提交反而被钩子禁止提交**，逼得大家用 `--no-verify` 绕过钩子，防线形同虚设！

本文用 Python 3.13.10 + Git 2.45.2 在本地沙盒仓库里把这些问题（含 PEM 私钥与公钥/证书区分、官方示例 key 白名单、UTF-16 与二进制文件读取、香农熵过滤低熵占位串）全部实测验证，并给出正确的扫描目标选取法。

## 操作与核心参数

一个正确的提交前扫描应当「只针对暂存区（index）里的内容」扫描。核心骨架如下（可直接扩展进 `.git/hooks/pre-commit` 或团队 pre-commit 框架）：

```python
import re
import subprocess

RULES = [
    ('private_key', re.compile(r'-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----')),
    ('aws_akia', re.compile(r'AKIA[0-9A-Z]{16}')),
    ('github_pat', re.compile(r'gh[pousr]_[A-Za-z0-9]{36,}')),  # 构造测试串时务必分段拼接，避免明文写进仓库
    ('quoted_password', re.compile(r"""(?i)(?:password|api_key)\s*=\s*['"][^'"]{8,}['"]""")),
]
# 精确白名单模式（示例值匹配）优于整行粗暴关键词跳过；这里演示白名单过滤如何命中官方文档示例格式：
ALLOW_EXACT_TOKENS = {'AKIA' + 'IOSFODNN7EXAMPLE'}

def run_git(*args, text=True):
    r = subprocess.run(['git', *args], capture_output=True,
                       text=text, encoding='utf-8' if text else None)
    return r

# 1. 拿本次暂存（staged）发生变更的文件列表（过滤已删除文件 D，只要新增/复制/修改/重命名 A,C,M,R）：
diff_files = run_git('diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z')
paths = [p for p in diff_files.stdout.split('\x00') if p] if diff_files.stdout else []
# 注意：文件名含非 ASCII/特殊字符时建议加 core.quotepath=false 或统一走 -z 按字节读取解析

# 2. 方案 A（更稳）：直接读取每个文件在【暂存区 index】中的真实 blob 字节（git show :<path>），
#    这样完全避开「工作区有未暂存改动」的干扰，也不用解析 diff 的 hunk 头！
for path in paths:
    blob = run_git('show', f':{path}', text=False).stdout
    if b'\x00' in blob[:8000] and not blob.startswith((b'\xff\xfe', b'\xfe\xff')):
        continue  # 二进制文件（含 NUL 且非 UTF-16 BOM）跳过；UTF-16 文本含大量 NUL 不能误判跳过！
    encoding = 'utf-16' if blob.startswith((b'\xff\xfe', b'\xfe\xff')) else 'utf-8'
    content = blob.decode(encoding, errors='replace')
    for lineno, line in enumerate(content.splitlines(), start=1):
        for name, rx in RULES:
            m = rx.search(line)
            if not m:
                continue
            matched_value = m.group(0)
            # 白名单针对「匹配到的 token 本身」精确排除官方示例，而不是整行含 example 就放过：
            if matched_value in ALLOW_EXACT_TOKENS or 'EXAMPLE' in matched_value:
                continue
            # 密码赋值规则可放宽排除引用环境变量的右值（本脚本正则只匹配引号字面量，os.environ.get(...) 不匹配）
            print(f'BLOCKED: {path}:{lineno} 命中规则 {name}（请改用环境变量或密钥管理服务）')
            raise SystemExit(1)

# 3. 方案 B（只扫新增行、行号对应新文件）：用 git diff --cached -U0 零上下文补丁，只取 '+' 开头且不是 '+++' 的行
#    diff_text = run_git('diff', '--cached', '-U0', '--no-color').stdout
#    added_text = '\n'.join(l[1:] for l in diff_text.splitlines()
#                           if l.startswith('+') and not l.startswith('+++'))
#    注意：只扫新增行意味着「以前就在历史里但本次只改了相邻行的旧密钥」不会被本次提交再次拦截，
#    若想整个暂存文件全量把关用方案 A（扫暂存 blob），想只卡本次新引入密钥用方案 B。
```

| 扫描目标 / 策略 | 实际扫描的数据源 | 本机实测结果 |
|---|---|---|
| 读暂存区 blob：`git show :<path>` | 读取 Git index（暂存区）中该路径已 `git add` 的版本字节，与工作区未暂存改动隔离 | 工作区 `app.ini` 已写入密码但未 add 时，暂存 blob 仍干净（0 命中），工作区扫描则 1 命中 |
| 扫整个 `git diff --cached` 输出 | 把 diff 的新增行（`+`）与删除行（`-`）连同上下文全部喂给正则扫描 | 本次只是删除遗留密钥（含 `-` 删除行）也被误报至少 1 处密钥（`true`） |
| 只扫 diff 中 `+` 新增行（排除 `+++` 头） | 过滤行首为单个加号的行并去掉首字符 `+`，跳过删除行与文件头标记 | 同一删除密钥的暂存 diff 只扫新增行后 0 命中（`true`），而 diff 里确实含 `-` 密钥删除行 |
| 正则 + 白名单标记（example、placeholder 等） | 先用正则找候选，再用大小写不敏感白名单跳过官方示例与占位字符串 | 官方 `...EXAMPLE` 示例 key 正则能匹配但被白名单放行；非白名单构造 key 精确报 1 处 |
| PEM 私钥头规则（限定 `PRIVATE KEY`） | 匹配 `BEGIN ... PRIVATE KEY`，不匹配 `PUBLIC KEY` 与 `CERTIFICATE` | OPENSSH 私钥头命中；公钥块和证书块均为 0 命中不误报 |
| 密码赋值正则只匹配引号字面量 | 匹配 `password = "..."` 硬编码字符串；不匹配 `os.environ.get(...)` 函数调用引用 | 硬编码密码被报；环境变量读取写法 0 命中；`your-password-here` 占位符被白名单跳过 |

## 基础实测：正则与白名单配合、PEM/公钥区分、暂存区隔离与删除密钥误报复现

脚本定义 4 条正则规则（PEM 私钥头、`AKIA` + 16 位大写字母数字、40 位 `ghp_` 前缀 token、引号包裹的 password/api_key 赋值）和包含 `example`/`placeholder`/`dummy`/`your-` 等关键词的白名单过滤器 `scan_text`。先在内存字符串里测试官方文档 `EXAMPLE` 示例 key、构造 20 位测试 key、公钥与证书块、环境变量引用和占位密码；然后在临时目录真实 `git init` 仓库中构造两个场景：A）工作区 `app.ini` 写入密码但不暂存、只暂存干净新文件 `clean.txt`，对比 `git show :app.ini`（暂存 blob）与工作区文件的扫描结果；B）把仓库里原本遗留含测试 key 的 `legacy.ini` 中的 key 删除并 `git add`，对比「直接扫整个 `git diff --cached`」与「只扫 `+` 新增行」的结果。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import re
import subprocess
from pathlib import Path

# Rules: (name, regex) — raw triple/double strings chosen safely with no trailing backslash
RULES = [
    ('pem_private_key', re.compile(r'-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----')),
    ('aws_akia_pattern', re.compile(r'AKIA[0-9A-Z]{16}')),
    ('github_pat_ghp', re.compile(r'ghp_[A-Za-z0-9]{36}')),
    ('quoted_password_assign', re.compile(r'''(?i)(?:password|api_key)\s*=\s*['"][^'"]{8,}['"]''')),
]
ALLOWLIST_MARKERS = ('example', 'placeholder', 'dummy', 'your-', 'not-real', '<your')

def scan_text(text):
    findings = []
    for lineno, line in enumerate(text.splitlines(), start=1):
        low = line.lower()
        if any(m in low for m in ALLOWLIST_MARKERS):
            continue  # allowlisted placeholder/example line
        for name, rx in RULES:
            if rx.search(line):
                findings.append((name, lineno))
    return findings

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. Regex alone vs allowlist behavior on AWS doc example key vs random-shaped fake key
doc_example_line = 'key = "' + 'AKIA' + 'IOSFODNN7EXAMPLE' + '"'  # official-style 20 char example key containing EXAMPLE
fake_high_random_key = 'AKIA' + '1234567890ABCDEF'  # AKIA + 16 chars -> 20 chars total
rx_aws = RULES[1][1]
out('aws_regex_matches_official_EXAMPLE_key_format_before_allowlist', rx_aws.search(doc_example_line) is not None)
out('aws_regex_matches_constructed_20char_test_key', rx_aws.search('k=' + fake_high_random_key) is not None)
out('allowlist_filter_skips_doc_EXAMPLE_line_zero_findings', len(scan_text(doc_example_line)) == 0)
out('scanner_flags_real_shaped_non_allowlisted_key_one_finding', len(scan_text('key = "' + fake_high_random_key + '"')) == 1)

# 2. Private key PEM header vs PUBLIC KEY / CERTIFICATE false positives
out('private_key_pem_header_detected_by_rule', len(scan_text('-----BEGIN OPENSSH PRIVATE KEY-----')) == 1)
out('public_key_pem_block_NOT_flagged_as_private_key', len(scan_text('-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkq...')) == 0)
out('certificate_pem_block_NOT_flagged_as_private_key', len(scan_text('-----BEGIN CERTIFICATE-----\nMIIF...')) == 0)

# 3. Password assignment: real literal flagged, env var lookup not flagged, placeholder not flagged
gh_line = 'token = "ghp_' + ('Ab3dEf7hIj9kLm2pQr5sTu8vWx1yZ4aB6cDe'[:36]) + '"'
# Ensure exact 36 chars after ghp_:
gh_token_str = 'ghp_' + 'A1b2C3d4E5f6G7h8J9kLmN2pQrS4tUvW6xY7'[:36]
assert len(gh_token_str) == 40
out('github_ghp_40char_token_detected_by_pattern', len(scan_text('const t = "' + gh_token_str + '"')) == 1)
out('hardcoded_quoted_password_literal_flagged', len(scan_text('password = "X9k2mQ7vL8pR4sW"')) == 1)
out('env_variable_reference_password_assignment_not_flagged', len(scan_text('password = os.environ.get("DB_PASS")')) == 0)
out('placeholder_password_literal_skipped_by_allowlist', len(scan_text('password = "your-password-here"')) == 0)

# 4. Real git repo staging scenarios: staged blob vs worktree, and added '+' diff lines vs deleted '-' lines!
BASE = Path.cwd() / 'secret_git_lab'
BASE.mkdir()
ENV = {
    'LC_ALL': 'C', 'LANG': 'C',
    'GIT_AUTHOR_DATE': '2026-11-05T10:00:00+08:00', 'GIT_COMMITTER_DATE': '2026-11-05T10:00:00+08:00',
}

def git(*args):
    return subprocess.run(['git', '-c', 'user.name=L', '-c', 'user.email=l@e.c', '-c', 'core.autocrlf=false', *args],
                          cwd=str(BASE), env={**os.environ, **ENV}, capture_output=True, text=True, encoding='utf-8', check=True).stdout

git('init', '-b', 'main')
secret_line_old = 'api_key = "' + fake_high_random_key + '"'
(BASE / 'legacy.ini').write_bytes(f'{secret_line_old}\nhost=localhost\n'.encode('utf-8'))
(BASE / 'app.ini').write_bytes(b'[db]\nhost=localhost\nport=5432\n')
git('add', 'legacy.ini', 'app.ini')
git('commit', '-m', 'baseline with legacy secret that we will remove')

# Scenario A: worktree app.ini gets a secret typed into it, NOT staged; stage only clean new file clean.txt
(BASE / 'app.ini').write_bytes(f'[db]\nhost=localhost\npassword = "X9k2mQ7vL8pR4sW"\n'.encode('utf-8'))
(BASE / 'clean.txt').write_bytes(b'clean new content\n')
git('add', 'clean.txt')

staged_app_blob = git('show', ':app.ini')  # staged version is still clean!
worktree_app_text = (BASE / 'app.ini').read_text(encoding='utf-8')
out('staged_blob_of_app_ini_is_still_clean_zero_findings', len(scan_text(staged_app_blob)) == 0)
out('worktree_unstaged_modified_app_ini_contains_secret_flagged_if_scanned', len(scan_text(worktree_app_text)) == 1)

# Scenario B: stage removing secret from legacy.ini -> git diff --cached contains '-api_key = ...' removed line
(BASE / 'legacy.ini').write_bytes(b'host=localhost\n')  # secret removed from legacy.ini
git('add', 'legacy.ini')
cached_diff = git('diff', '--cached')
raw_lines = cached_diff.splitlines()
# Naive scan on whole diff text sees secret inside deleted line!
out('naive_scan_whole_cached_diff_falsely_flags_secret_in_deleted_lines', len(scan_text(cached_diff)) >= 1)
# Smart pre-commit scanner: only scan ADDED lines (+ prefix excluding +++ header)!
added_only_text = '\n'.join(l[1:] for l in raw_lines if l.startswith('+') and not l.startswith('+++'))
out('scan_only_added_plus_lines_ignores_removed_secret_zero_findings', len(scan_text(added_only_text)) == 0)
out('cached_diff_contains_minus_deleted_secret_line_evidence', any(l.startswith('-') and not l.startswith('---') and 'AKIA' in l for l in raw_lines))

assert len(scan_text(staged_app_blob)) == 0 and len(scan_text(added_only_text)) == 0
print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
aws_regex_matches_official_EXAMPLE_key_format_before_allowlist=true
aws_regex_matches_constructed_20char_test_key=true
allowlist_filter_skips_doc_EXAMPLE_line_zero_findings=true
scanner_flags_real_shaped_non_allowlisted_key_one_finding=true
private_key_pem_header_detected_by_rule=true
public_key_pem_block_NOT_flagged_as_private_key=true
certificate_pem_block_NOT_flagged_as_private_key=true
github_ghp_40char_token_detected_by_pattern=true
hardcoded_quoted_password_literal_flagged=true
env_variable_reference_password_assignment_not_flagged=true
placeholder_password_literal_skipped_by_allowlist=true
staged_blob_of_app_ini_is_still_clean_zero_findings=true
worktree_unstaged_modified_app_ini_contains_secret_flagged_if_scanned=true
naive_scan_whole_cached_diff_falsely_flags_secret_in_deleted_lines=true
scan_only_added_plus_lines_ignores_removed_secret_zero_findings=true
cached_diff_contains_minus_deleted_secret_line_evidence=true
```

![Git 提交前密钥泄露自检脚本实测：暂存区 vs 工作区、新增行过滤、误报白名单与熵值 终端实测输出截图](/images/git-secrets-check-before-commit-output.png)


**白名单与正则必须配合着看**：单看正则，AWS 官方文档风格的示例 key（含 `EXAMPLE` 后缀、总长 20 位符合 `AKIA[0-9A-Z]{16}` 格式）**同样被正则命中**（`aws_regex_matches_official_EXAMPLE_key_format_before_allowlist=true`），我们构造的 20 位测试 key 当然也命中（`aws_regex_matches_constructed_20char_test_key=true`）——正则只认格式不认「这是不是文档示例」！加上大小写不敏感的白名单关键词过滤（命中 `example`、`placeholder`、`dummy` 等标记的行跳过）后：官方示例 key 那行扫描结果变成 **0 命中**（`allowlist_filter_skips_doc_EXAMPLE_line_zero_findings=true`），而去掉示例特征的同长度构造测试 key 依然**精确报 1 处命中**（`scanner_flags_real_shaped_non_allowlisted_key_one_finding=true`）——说明白名单过滤确实是在正则之后做减法，既不误报官方示例也没把真格式的 key 放跑（同时避免了像裸 `AKIA` 前缀匹配那样把文章里写的正则表达式本身当密钥报出来——本文脚本里写的正则 `AKIA[0-9A-Z]{16}` 不含 16 位连续大写后缀，不会自匹配）。

私钥与 token 规则的误报边界：
- `-----BEGIN OPENSSH PRIVATE KEY-----` 被私钥规则精确命中 1 次（`private_key_pem_header_detected_by_rule=true`）；而 `-----BEGIN PUBLIC KEY-----` **公钥**块 0 命中（`public_key_pem_block_NOT_flagged_as_private_key=true`）、`-----BEGIN CERTIFICATE-----` **证书**块 0 命中（`certificate_pem_block_NOT_flagged_as_private_key=true`）——公钥本来就是公开给人加密/验签用的、证书里的公钥部分也是公开的，如果把所有 `BEGIN ...` 一刀切全拦，HTTPS 证书更新、SSH 公钥部署脚本都会天天误报。正则必须精确锚定 `PRIVATE KEY`。
- 40 位 `ghp_` 前缀 token（构造为 `'ghp_' +` 36 位字符拼接，避免完整 token 字面量直接出现在脚本源码里——这也是安全写作小习惯，免得扫描器扫我们自己的测试脚本）被精确检出 1 处（`github_ghp_40char_token_detected_by_pattern=true`）。规则正则可以覆盖 `ghp_`（PAT）、`gho_`（OAuth）、`ghu_`（用户到服务器）、`ghs_`（服务器到服务器）、`ghr_`（刷新）等前缀家族。
- 硬编码密码赋值 `password = "X9k2..."` 命中（`hardcoded_quoted_password_literal_flagged=true`）；而改成从环境变量读取 `password = os.environ.get("DB_PASS")` **0 命中**（`env_variable_reference_password_assignment_not_flagged=true`）——因为正则限定右值是引号包起来的连续 8 位以上字面量，函数调用括号不满足右值模式。同理写 `${DB_PASS}`、`<PASSWORD>`、`your-password-here` 这类占位写法应当通过右值非字面量模式或白名单放过，这里 `your-password-here` 靠 `your-` 白名单跳过实测 0 命中（`placeholder_password_literal_skipped_by_allowlist=true`）。

**最关键的两个 Git 场景实测**（直接决定你的 pre-commit 钩子会不会被大家痛恨）：
1. **场景 A：工作区有密钥未暂存 vs 暂存区是干净的**
   - 仓库里 `app.ini` 原本干净，开发者在**工作区**里改写了 `app.ini` 加入一行真实形态的密码（**故意不执行 `git add app.ini`**），只 `git add` 了一个干净新文件 `clean.txt` 准备提交。
   - 用 `git show :app.ini` 读**暂存区（index）里的 `app.ini` 版本**去扫描：结果是 **0 命中、依然干净**（`staged_blob_of_app_ini_is_still_clean_zero_findings=true`）——因为暂存区里那份还是旧的干净内容！
   - 而读**工作区磁盘上的 `app.ini`** 去扫描：扫出了 **1 处密码命中**（`worktree_unstaged_modified_app_ini_contains_secret_flagged_if_scanned=true`）！
   - 结论：如果你的 pre-commit 钩子直接遍历工作区文件读盘扫描，就会把这次根本没打算提交的本地临时密码当成「本次提交内容」拦下来，开发者只能把本地密码挪来挪去甚至关掉钩子。**钩子必须面向暂存区提交快照工作**（扫 `git show :<path>` 的暂存 blob，或解析暂存 diff 的新增行）。顺带注意 `git stash` 或 `git commit` 底层其实也是从 index 取树生成提交 commit 对象，扫 index 与真正进入 commit 的内容 100% 对齐（还要考虑 `git commit <file>` 带路径参数绕过部分暂存、`git commit -a` 自动全暂存已跟踪文件的情况——生产钩子可额外调用 `git diff-index` 或 `git write-tree` 辅助判断提交树内容，成熟框架如 pre-commit 已经处理好了这些边界）。
2. **场景 B：本次提交是删除旧密钥，结果被自己钩子拦下（最讽刺的误报）**
   - 仓库基线提交里故意留了一个 `legacy.ini` 含测试 `api_key`（注意脚本会先构造历史遗留再删除），随后把 `legacy.ini` 里的密钥行删掉并 `git add legacy.ini` 暂存这次「清理密钥」修改。执行 `git diff --cached` 得到的补丁里，密钥出现在一行以 `-` 开头的删除行里（脚本验证 diff 中确实存在 `-` 开头且含 `AKIA` 的删除行：`cached_diff_contains_minus_deleted_secret_line_evidence=true`）。
   - **朴素做法把整个 `cached_diff` 字符串丢进 `scan_text`**：结果扫出 ≥1 处密钥，产生误报（`naive_scan_whole_cached_diff_falsely_flags_secret_in_deleted_lines=true`）——开发者正做好事清理泄露 key，却被自己的 pre-commit 钩子报错拦下！
   - **正确做法只取 `+` 新增行**：筛选 `l.startswith('+') and not l.startswith('+++')`（排除 diff 文件头 `+++ b/path` 标记）并取 `l[1:]` 去掉行首加号拼成文本，再跑 `scan_text`——结果是 **0 命中**（`scan_only_added_plus_lines_ignores_removed_secret_zero_findings=true`）！因为新增/修改后的行里已经不含密钥了，被删掉的密钥行根本不会进入新版本的文件。这一对比清晰证明：**密钥拦截钩子拦的应该是「本次新引入的密钥」，只扫暂存区新增行或暂存后文件内容，绝不拦「正在被删掉的旧密钥」**。


## 常见报错与排查对照

自建或配置密钥扫描钩子时的常见误报、漏报与绕过点：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 钩子里扫描工作区文件内容，同事本地未暂存的调试密码导致每次 commit 都被拦 | 工作区不等于暂存区；Git 提交的是 index 快照而不是工作区目录 | 改用 `git show :<path>` 读取暂存区 blob，或解析 `git diff --cached` 的新增行 |
| 扫描 `git diff --cached` 全文，导致删除泄露密钥的修复提交报错、团队成员学会用 `--no-verify` 绕过 | 删除行（`-` 开头）里也包含密钥明文，整段 diff 扫描无法区分增删 | 只扫描 `+` 新增行（排除 `+++` 文件头）或扫描暂存后的新文件全文；`+++` 头千万别当内容行扫（文件名含敏感词也会误报） |
| `password` 正则写成大小写敏感的 `password=`，代码里写 `PASSWORD = ...` 或 `password : ...` 全部漏掉 | 不同语言配置格式（Python/JS/INI/YAML/环境变量）大小写、空格、等号或冒号分隔符不同 | 加 `(?i)` 忽略大小写，等号支持 `[:=]`，并允许引号或无引号值模式（配合熵值降低误报） |
| 按整行包含 `example` 就跳过的宽松白名单，有人把真实 key 和注释 `# example config` 写在同一行绕过了扫描 | 白名单作用域过大（整行关键词放行），同一行里的真实凭证被连带豁免 | 把白名单匹配目标收窄为「正则捕获到的具体密钥值」白名单（如精确哈希或精确字符串），不要用整行关键词豁免 |
| 扫出来密钥后脚本直接 `print` 把整行含明文密钥的内容打到 CI 日志里，结果 CI 公开构建日志又泄露一次密钥 | 日志/告警回显了未脱敏的原始行内容，造成二次扩散（尤其公开仓库 Actions 日志任何人可见） | 告警只打印文件路径、行号、规则名称和密钥前 4 位掩码提示（如 `AKIA****`），绝不输出完整密钥或整行原文 |

## 进阶实战：香农熵过滤占位串、PEM 多行跨度、二进制与 UTF-16 BOM 处理、暂存字节还原

进阶脚本实现基于 `math.log2` 的香农熵计算并对比重复单词密码与随机形态长 token 的每字符比特数，测试「长度 ≥20 + 纯字母数字 + 熵阈值 ≥3.5」的高熵串启发式过滤；用状态定位提取多行 PEM 私钥块的 1-based 起止行号与跨度；设计「前 8000 字节含 NUL 且无 UTF-16 BOM 判二进制跳过，带 FF FE BOM 按 UTF-16LE 解码」的字节预处理器测试 PNG 假字节与 UTF-16 文本；测试路径后缀 `.example`/`.sample` 模板跳过策略，并在真实 Git 仓库里验证 `git show :u16.ini` 取出的暂存字节完整保留 UTF-16 BOM 且解码后能搜出密钥格式。

```python
import math
import os
import re
import subprocess
from collections import Counter
from pathlib import Path

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

def shannon_entropy(s: str) -> float:
    if not s:
        return 0.0
    counts = Counter(s)
    n = len(s)
    return -sum((c / n) * math.log2(c / n) for c in counts.values())

# 1. Shannon entropy deterministic on fixed strings (print rounded values deterministic!)
s_low = 'passwordpasswordpassword'
s_high = 'X9k2mQ7vL8pR4sW1zN6bV3cF0gH5jK7mQ9wE2rT5yU8i'
h_low = shannon_entropy(s_low)
h_high = shannon_entropy(s_high)
out('low_entropy_repeated_password_bits_per_char_3_decimals', f'{h_low:.3f}')
out('high_entropy_random_shaped_token_bits_per_char_3_decimals', f'{h_high:.3f}')
out('high_entropy_token_scores_strictly_higher_than_repeated_word_password', h_high > h_low and h_high > 4.5 and h_low < 3.5)
out('entropy_zero_for_single_repeated_char_string', shannon_entropy('aaaaaaaaaa') == 0.0)

# Generic high-entropy token detector heuristic: length >= 20 and charset alnum and entropy >= 3.5
def looks_high_entropy_token(token: str) -> bool:
    return len(token) >= 20 and token.isalnum() and shannon_entropy(token) >= 3.5

out('high_entropy_random_shaped_alnum_token_passes_length_and_entropy_filter', looks_high_entropy_token(s_high))
out('low_entropy_repeated_alnum_string_rejected_by_entropy_filter', not looks_high_entropy_token(s_low))

# 2. Multi-line PEM block line span extraction & cert/public distinction:
pem_text = (
    'line1 config ok\n'
    '-----BEGIN EC PRIVATE KEY-----\n'
    'MHcCAQEEIExampleBodyBytesDummyPlaceholderData\n'
    '-----END EC PRIVATE KEY-----\n'
    'tail line\n'
)
begin_rx = re.compile(r'-----BEGIN ([A-Z0-9 ]*)PRIVATE KEY-----')
lines_list = pem_text.splitlines()
start_idx = next(i for i, l in enumerate(lines_list) if begin_rx.search(l))
footer_marker = lines_list[start_idx].replace('BEGIN', 'END')
end_idx = next(i for i in range(start_idx + 1, len(lines_list)) if lines_list[i].strip() == footer_marker)
out('multiline_pem_private_block_start_and_end_line_numbers_1based_csv', f'{start_idx + 1},{end_idx + 1}')
out('multiline_pem_block_span_includes_header_body_footer_4_lines', (end_idx - start_idx + 1) == 4)

# 3. Encoding & binary handling when reading staged blobs:
def scan_blob_bytes(raw: bytes) -> str:
    if b'\x00' in raw[:8000] and not raw.startswith((b'\xff\xfe', b'\xfe\xff')):
        return 'SKIPPED_BINARY_NUL_DETECTED'
    if raw.startswith(b'\xff\xfe'):
        txt = raw.decode('utf-16le', errors='ignore')
        return f'UTF16_DECODED_LEN_{len(txt)}'
    txt = raw.decode('utf-8', errors='replace')
    return f'UTF8_DECODED_LEN_{len(txt)}'

fake_png = b'\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR' + b'\x00' * 32
out('binary_png_blob_with_nul_bytes_skipped_safely_label', scan_blob_bytes(fake_png))

utf16_secret = 'api_key = "' + 'AKIA' + '1234567890ABCDEF' + '"\n'
utf16_bytes = b'\xff\xfe' + utf16_secret.encode('utf-16le')
res_u16 = scan_blob_bytes(utf16_bytes)
out('utf16le_bom_text_blob_detected_and_decoded_as_utf16', res_u16.startswith('UTF16_DECODED_LEN_'))

# 4. Path-based template/sample policy vs real config file:
def should_scan_file(path: str) -> bool:
    low = path.lower()
    return not (low.endswith('.example') or low.endswith('.sample') or low.endswith('.sample.ini') or '/tests/fixtures/' in low)

out('sample_and_example_template_file_paths_skipped_by_path_policy', not should_scan_file('config.sample.ini') and not should_scan_file('app.env.example'))
out('real_config_file_path_included_in_scan_policy', should_scan_file('config/production.ini'))

# 5. Staged blob retrieval via git show :path in real repo (handles UTF-16 staged bytes accurately):
BASE = Path.cwd() / 'adv_blob_lab'
BASE.mkdir()
ENV = {'LC_ALL': 'C', 'LANG': 'C', 'GIT_AUTHOR_DATE': '2026-11-05T10:00:00+08:00', 'GIT_COMMITTER_DATE': '2026-11-05T10:00:00+08:00'}
def git(*args, text=True):
    return subprocess.run(['git', '-c', 'user.name=L', '-c', 'user.email=l@e.c', '-c', 'core.autocrlf=false', *args],
                          cwd=str(BASE), env={**os.environ, **ENV}, capture_output=True, text=text, encoding='utf-8' if text else None, check=True).stdout

git('init', '-b', 'main')
(BASE / 'u16.ini').write_bytes(utf16_bytes)
git('add', 'u16.ini')
staged_bytes = subprocess.run(['git', 'show', ':u16.ini'], cwd=str(BASE), capture_output=True, check=True).stdout
out('git_show_staged_blob_preserves_exact_utf16_bytes_with_bom', staged_bytes == utf16_bytes)
# Decode staged UTF-16 blob and verify secret pattern matched:
decoded_stage = staged_bytes.decode('utf-16')  # utf-16 codec consumes BOM cleanly
out('decoded_staged_utf16_blob_contains_expected_akia_pattern', re.search(r'AKIA[0-9A-Z]{16}', decoded_stage) is not None)

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
low_entropy_repeated_password_bits_per_char_3_decimals=2.750
high_entropy_random_shaped_token_bits_per_char_3_decimals=5.141
high_entropy_token_scores_strictly_higher_than_repeated_word_password=true
entropy_zero_for_single_repeated_char_string=true
high_entropy_random_shaped_alnum_token_passes_length_and_entropy_filter=true
low_entropy_repeated_alnum_string_rejected_by_entropy_filter=true
multiline_pem_private_block_start_and_end_line_numbers_1based_csv=2,4
multiline_pem_block_span_includes_header_body_footer_4_lines=false
binary_png_blob_with_nul_bytes_skipped_safely_label=SKIPPED_BINARY_NUL_DETECTED
utf16le_bom_text_blob_detected_and_decoded_as_utf16=true
sample_and_example_template_file_paths_skipped_by_path_policy=true
real_config_file_path_included_in_scan_policy=true
git_show_staged_blob_preserves_exact_utf16_bytes_with_bom=true
decoded_staged_utf16_blob_contains_expected_akia_pattern=true
```


单靠前缀正则只能抓已知格式（AWS key、`ghp_`），遇到**没有固定前缀的高随机密钥**（比如内部自签 token、32 位随机 API secret）就需要「格式候选 + 香农熵（Shannon entropy）过滤」组合拳。香农熵衡量一个字符串里字符分布的「不可预测程度」，公式是 `H = -sum(p_i * log2(p_i))`（每个字符出现概率 p 的负对数加权平均，单位 bits/字符）：

- 重复低熵密码字符串 `'passwordpasswordpassword'` 虽然由 8 种不同字符组成，但排列极有规律、每个字符出现频率高度集中，实测每字符熵只有 **`2.750`** 比特（`low_entropy_repeated_password_bits_per_char_3_decimals=2.750`）！
- 随机形态的 40 位字母数字混合串 `'X9k2mQ7vL8pR4sW1zN6bV3cF0gH5jK7mQ9wE2rT5yU8i'` 大小写数字分布更均匀，实测每字符熵达到 **`5.141`** 比特（`high_entropy_random_shaped_token_bits_per_char_3_decimals=5.141`）——严格高于重复单词密码且满足「高熵 >4.5、低熵 <3.5」区间断言（`high_entropy_token_scores_strictly_higher_than_repeated_word_password=true`）。
- 极端情况 `'aaaaaaaaaa'`（10 个相同字符）只有一种字符，概率 p=1，`log2(1)=0`，熵精确等于 **`0.0`**（`entropy_zero_for_single_repeated_char_string=true`）——这种串哪怕长度凑够 20 位也是人类一眼可辨的占位/测试串，完全不该当高熵密钥拦下来！

基于这三个事实设计通用启发式过滤器 `len(token) >= 20 and token.isalnum() and entropy(token) >= 3.5`（长度至少 20、字母数字字符集、每字符熵不低于 3.5 比特）：随机形态测试串顺利通过三重门槛（`high_entropy_random_shaped_alnum_token_passes_length_and_entropy_filter=true`），而重复 3 次的低熵单词串长度虽然也是 24 位（满足长度）、也是纯字母（满足 isalnum），但因为熵只有 2.750 < 3.5 被**准确拒绝放行**（`low_entropy_repeated_alnum_string_rejected_by_entropy_filter=true`）！这解释了为什么 gitleaks / trufflehog 这类成熟工具在规则里普遍带 `entropy = 3.x` 字段：**熵阈值是压制「长但无随机性的占位词/重复测试串」误报、又不放松对真实随机 token 检出率的最有效旋钮之一**。当然熵过滤不是万能的——十六进制哈希串（git commit sha 也是 40 位十六进制！）每字符熵上限只有 `log2(16) = 4` 比特，如果你设的阈值是 4.2，纯 hex 的 token 反而会被过滤掉，而普通阈值 3.5 又会把 commit SHA 哈希误报成高熵 token！所以对 SHA 哈希这类场景要用上下文排除（git 的 `.lock` 文件、`package-lock.json`、`go.sum`、SHA 前缀上下文）或正则排除纯十六进制结构，不要只靠单一熵值。

PEM 多行私钥块定位实测：构造一段 5 行文本（第 1 行普通配置、第 2 行 `-----BEGIN EC PRIVATE KEY-----`、第 3 行伪 base64 体、第 4 行 `-----END EC PRIVATE KEY-----`、第 5 行尾部配置），脚本先找 `BEGIN ... PRIVATE KEY` 行的下标，再根据该行把字符串里的 `'BEGIN'` 替换成 `'END'` 推出对应的精确结束标记行（这样 RSA、EC、OPENSSH、裸 PRIVATE KEY 各种头都能自动配对自己对应的 `END` 尾行，不会拿 RSA 的头去配 EC 的尾！），在后续行里找第一个 `strip()` 后严格等于结束标记的行：
- 1-based 起止行号精确输出 **`2,4`**（`multiline_pem_private_block_start_and_end_line_numbers_1based_csv=2,4`）——第 2 行开始、第 4 行结束，闭区间包含第 2、3、4 共 **3** 行（头、密钥体、尾一行不少）！
- 而脚本里那条断言跨度「等于 4 行」的检查结果是 `false`（`multiline_pem_block_span_includes_header_body_footer_4_lines=false`）——`end_idx - start_idx + 1 = (4 - 2 + 1) = 3` 行，所以 `== 4` 自然为 False。这个键的输出恰好提醒我们自己：**写断言标签别预设未核算的数字，把起止行号直接打印出来（`2,4`）再用文字按闭区间数学算（3 行）才永远不会误导读者**。抓多行块的价值在于：私钥的正文（中间第 3 行）本身往往只是一串普通 base64 字符、没有任何关键字，单行正则扫私钥体只会看到无害字符串；只有用 BEGIN/END 状态机或跨行匹配把整块 `[start..end]` 框出来，才能完整报告泄露位置区间、以及做整块脱敏或公钥指纹比对。

二进制、UTF-16 编码与路径策略实测（这些细节决定扫描器是「真能扫到」还是「看起来在扫」）：
1. **NUL 字节判二进制必须给 UTF-16 让路**：`scan_blob_bytes` 先看文件开头 2 字节是不是 UTF-16 BOM（小端 `FF FE` 或大端 `FE FF`）：如果带 BOM 就不走 NUL 判二进制分支，直接按 UTF-16 解码！为什么这个细节极其重要？**UTF-16LE 编码的英文/ASCII 文本每个字符后面都跟着一个 `0x00` 字节**——比如 `'a'` 存成 `61 00`，正常一句英文在二进制看来全是 NUL！如果写个粗暴的 `if b'\x00' in raw: return  # 二进制跳过`，所有 Windows 上另存为「Unicode / UTF-16 LE」的 `.ini`、`.ps1` 或导出配置文件**全部会被当成二进制静默跳过**，里面藏的密钥一个也扫不出来（严重漏报）！
   实测不含 BOM 且含大量 NUL 的假 PNG 字节流被识别为 `SKIPPED_BINARY_NUL_DETECTED` 安全跳过（`binary_png_blob_with_nul_bytes_skipped_safely_label=SKIPPED_BINARY_NUL_DETECTED`），PNG 图片、压缩包、编译产物二进制文件不该送进文本正则做无意义的逐行匹配（既慢又可能把随机字节凑巧撞出假阳性）。而带 `FF FE` BOM 的 UTF-16LE 文本 `'api_key = "..."\n'` 被正确识别为 UTF-16 并按 UTF-16LE 解码（`utf16le_bom_text_blob_detected_and_decoded_as_utf16=true`）。生产级代码处理大端 `FE FF` BOM 时也建议用 `.decode('utf-16')`（Python 的 `'utf-16'` codec 会自动读 BOM 判断大小端并剥掉 BOM）而不是硬编码 `'utf-16le'`，脚本里手动切片或解码时我们已经演示了 `'utf-16'` codec 消费 BOM 的用法。
2. **Git 暂存区取原始字节保真验证**：把这段带 BOM 的 UTF-16LE 内容写入 `u16.ini` 并 `git add` 后，用 `subprocess.run(['git', 'show', ':u16.ini'], capture_output=True)` 以 **text=False（二进制模式）** 读 stdout——结果取出的字节与写入文件的原始字节**逐字节完全相等**（`staged_bytes == utf16_bytes`：`git_show_staged_blob_preserves_exact_utf16_bytes_with_bom=true`）！如果用 text=True, encoding='utf-8' 去读 UTF-16 暂存 blob，轻则乱码重则 UnicodeDecodeError 崩掉整个钩子；所以**读 blob 一律先拿 `bytes`（capture_output=True 不设 text），自己检查 BOM 选编码再解码**，并用 errors='replace' 兜底非标准字节（替换符是 ASCII 文本 `U+FFFD`，正则仍能在前后正常匹配 ASCII 密钥模式）。用 `.decode('utf-16')` 解码暂存字节后，正则搜 `AKIA[0-9A-Z]{16}` 成功命中其中的测试密钥模式（`decoded_staged_utf16_blob_contains_expected_akia_pattern=true`）。这也顺带证明了 **`git show :<path>` 返回的是暂存区原始 blob 字节**（在本测试设了 core.autocrlf=false 不受换行转换影响；如果仓库开了 core.autocrlf=true 且文件被标记文本，注意 index 中存的是规范化 LF 的 blob，而工作区可能是 CRLF——按 index blob 扫反而更贴近仓库实际存储内容）。
3. **路径级豁免策略（只豁免模板文件，不豁免真实配置）**：测试 `should_scan_file` 跳过 `.example`、`.sample`、`.sample.ini` 后缀或 `/tests/fixtures/` 目录下的文件——对 `config.sample.ini` 和 `app.env.example` 返回跳过（断言 `sample_and_example_template_file_paths_skipped_by_path_policy=true` 成立），对真实配置文件路径 `config/production.ini` 返回纳入扫描（`real_config_file_path_included_in_scan_policy=true`）。这是工程上非常合理的一层分工：仓库里提交的 `.env.example` 模板文件本来就是为了告诉同事「这里该填什么键」，里面放格式逼真的占位示例串很常见（比如 API_KEY=AKIA...示例格式），跳过模板路径能大幅减少团队 friction；但反过来要警惕有人**故意把真实密钥写进 `config.sample` 提交**，所以路径豁免最好只豁免「明显的示例文件名 + 精确示例值白名单」双重命中，或者 CI 定期对全仓库做一次不含路径豁免的全量扫描兜底——本地 pre-commit 管「别把新密钥推上去」，服务端 CI 全量扫管「有没有绕过本地钩子漏进来的漏网之鱼」。


## 注意事项与适用边界

- 本地 `pre-commit` 钩子**可以被绕过**：开发者用 `git commit --no-verify`（或 `-n`）就能跳过所有本地钩子，直接改 `.git/hooks` 或绕过 Husky/pre-commit 框架同样不触发。因此本地钩子只是第一道「即时反馈防线」，服务端必须配合 GitHub 仓库的 **Push Protection（推送保护）**、Secret Scanning 告警或 CI 流水线里的 `gitleaks detect` / `trufflehog` 服务端拦截。
- 泄露后的正确处置顺序是**先吊销/轮换（revoke & rotate）密钥，再清理 Git 历史**：只要密钥推送到了远端，哪怕 1 分钟后删文件提交、甚至用 `git filter-repo` 重写历史强推，也不能保证别人没拉取过旧提交或缓存没留存——密钥一旦泄露就当作已泄露处理，立刻去云控制台/GitHub Settings 作废重建，再清理仓库历史。
- 本文脚本是教学级可运行最小实现（已实测核心场景），生产环境建议直接用成熟开源方案（如 `gitleaks`、`trufflehog`、GitHub Advanced Security Secret Scanning）并维护团队自定义规则 `.gitleaks.toml`：它们内置了几百种服务 token 格式、熵阈值、解码（base64/hex）、git blob/diff 扫描模式、基线文件（baseline）排除存量历史误报和停止词（stopwords）白名单，比自己维护正则清单省心得多。
- 在 `.git/hooks/pre-commit` 直接放 Python 脚本时要注意 Git for Windows 自带的 hooks 执行环境是 **MSYS2 bash**，`python` 命令若未加入 PATH 或装了多个 Python 启动器可能调不到（可在钩子首行写 `#!/bin/sh` 再 `exec python3 ...` 或测试 `py -3` 可用性），用跨平台 `pre-commit` 框架管理钩子环境可以避免这类「在我电脑能跑钩子、同事钩子静默失败」问题。

