---
title: git commit 基础参数实测：多个 -m 段落、-a 不含未跟踪文件、--allow-empty 与 stdin
slug: git-commit-basics
summary: 实测 commit 多个 -m 分段、-a 漏未跟踪文件、空提交与 stdin 读说明。
category: git-github
tools:
- git
toolVersion: Git 2.45.2 (Windows)
verifiedAt: '2026-12-08'
publishedAt: '2026-12-08'
tags:
- git
- git-workflow
- cli
---

`git commit` 人人天天敲，但基础参数的几个边界在自动化脚本里经常被用错：

- 连续传多个 `-m`（`git commit -m 标题 -m 正文段1 -m 正文段2`）时，Git 把每一段当成独立段落，中间自动插入**一个空行**分隔（比自己在一条字符串里手打换行清爽得多）。
- `git commit -a`（或 `-am`）里的 `a` 是「所有**已跟踪**文件的修改都自动暂存再提交」——**它绝对不会把从未 `git add` 过的未跟踪新文件加进来**！很多人以为 `-am` 就是「全部文件一把提交」，结果新建文件全漏在仓库外。
- 工作区没有任何新改动时普通 `git commit` 会失败退出（退出码非零、HEAD 不动）；加 `--allow-empty` 允许提交一个「空提交」——新提交哈希变了但 **tree 树对象哈希与父提交完全相同**（文件快照一点没变）。
- `git commit -F -`（大写 F 加横线）从**标准输入 stdin** 读取完整提交说明：Python/脚本里用 `input=` 直接喂多行字符串最干净，不用受 shell 引号转义折磨。

下面全部在隔离临时仓库真实执行验证。

## 操作与核心参数

日常与脚本化 git commit 的安全常用参数：

```bash
# 1) 单行标题 + 多段落正文：多个 -m 参数自动以空行分段（subject/body 分界干净）
git commit -m "fix: 修复登录超时重试" -m "在网关超时后增加指数退避重试。" -m "关联 Issue #123"

# 2) 只自动暂存已跟踪文件的修改（不包含未跟踪新文件！新文件仍需先 git add）
git commit -am "chore: 更新已有配置"

# 3) 显式允许创建无文件改动的空提交（用于触发流程、占位里程碑标记等）
git commit --allow-empty -m "chore: trigger pipeline checkpoint"

# 4) 从文件或标准输入读取完整提交说明（脚本多行说明首选）
git commit -F commit-msg.txt
# Python 里：subprocess.run(['git', 'commit', '-F', '-'], input=msg_text, text=True, encoding='utf-8')
git log -1 --format=%B    # 查看完整原始提交说明（含 subject 和 body）
git log -1 --format=%s    # 只看标题行 subject
```

| 参数 / 选项 | 行为规则 | 本机实测结论 |
|---|---|---|
| 多个 `-m msg1 -m msg2` | 每个 `-m` 被视为一段独立段落，段与段之间用一个空白行（双换行）连接 | 原始说明含 `subject line` + 空行 + `paragraph one` + 空行 + `paragraph two`；`%s` 只取首行标题，`%b` 正文含两段不含标题 |
| `-a` / `-am`（`--all`） | 提交前自动把所有**已跟踪**文件的修改和删除暂存进索引再提交；**不包含未跟踪文件** | 已跟踪 `tracked.txt` 改动进入提交；新建未 add 的 `brand-new-untracked.txt` 不在提交树里且 `status` 仍为 `??` 未跟踪 |
| 无改动提交 vs `--allow-empty` | 没有暂存改动时普通 commit 退出码非零且不移动 HEAD；`--allow-empty` 允许在无文件变更时生成新提交 | 干净工作区普通 commit 失败且 HEAD SHA 不变；`--allow-empty` 成功生成新提交 SHA，且 `HEAD^{tree}` 与父提交 tree 哈希完全一致 |
| `-F <文件>` 与 `-F -` | 从指定文件读取提交说明；文件名写单个横线 `-` 时从标准输入（stdin）读取 | 向 `git commit -F -` 的 stdin 喂两行标题加正文的多行文本，提交后 `%B` 读回内容与原字符串逐字相等 |
| `--cleanup=<模式>` 对说明清洗（进阶） | `strip` 去掉 `#` 注释行并清理空白；`whitespace` 去首尾空白但保留 `#` 行；`verbatim` 原样保留一字不动 | 实测三模式分别精确满足：strip 无 hash 行无尾空格；verbatim 两者都保留；whitespace 保留 hash 行但去掉尾部空格 |

## 基础实测：验证 -m 段落拼接、-a 漏新文件、空提交树哈希与 stdin 提交说明

脚本在隔离 Git 仓库（沙盒 `GIT_CONFIG_GLOBAL`、关闭系统配置、本地固定测试身份、关闭 GPG 签名）里做初始提交后，依次修改已跟踪文件、放入一个从未 `git add` 的新文件，运行 `git commit -am` 检查提交树和 `status`；在干净跟踪树状态下测试不带与带 `--allow-empty` 的 commit；最后通过 Python `input=` 管道给 `git commit -F -` 发送多行提交说明并用 `git log --format=%B` 核对读回文本。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import subprocess, pathlib, os

env = dict(os.environ)
env['GIT_CONFIG_NOSYSTEM'] = '1'
env['GIT_CONFIG_GLOBAL'] = str(pathlib.Path.cwd() / '.gitconfig-sandbox')

def git(cwd, *args, input_bytes=None, check=True):
    r = subprocess.run(['git', *args], cwd=cwd, env=env, input=input_bytes, capture_output=True)
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed: {r.stderr.decode("utf-8", "replace")}')
    return r

repo = pathlib.Path('repo')
git('.', 'init', '-b', 'main', 'repo')
for k, v in [('user.name','Tester'),('user.email','tester@example.com'),('commit.gpgsign','false')]:
    git(repo, 'config', k, v)

(repo / 'tracked.txt').write_bytes(b'v1\n')
git(repo, 'add', '.')
git(repo, 'commit', '-m', 'initial')

# 1. Multiple -m arguments create separate paragraphs separated by blank line
(repo / 'tracked.txt').write_bytes(b'v2\n')
git(repo, 'add', 'tracked.txt')
git(repo, 'commit', '-m', 'subject line', '-m', 'paragraph one', '-m', 'paragraph two')
raw_msg = git(repo, 'log', '-1', '--format=%B').stdout.decode('utf-8').replace('\r\n', '\n')
subj = git(repo, 'log', '-1', '--format=%s').stdout.decode().strip()
body = git(repo, 'log', '-1', '--format=%b').stdout.decode('utf-8').replace('\r\n', '\n')
print('multi_m_raw_message_has_blank_line_paragraphs=' + str('subject line\n\nparagraph one\n\nparagraph two' in raw_msg))
print('multi_m_subject_is_first_paragraph=' + str(subj == 'subject line'))
print('multi_m_body_contains_both_paragraphs_not_subject=' + str('paragraph one' in body and 'paragraph two' in body and 'subject line' not in body))

# 2. commit -a stages tracked modifications ONLY, never untracked new files
(repo / 'tracked.txt').write_bytes(b'v3\n')
(repo / 'brand-new-untracked.txt').write_bytes(b'never git added\n')
git(repo, 'commit', '-am', 'commit with dash a')
tree_files = git(repo, 'ls-tree', '--name-only', 'HEAD').stdout.decode().splitlines()
status_lines = git(repo, 'status', '--porcelain').stdout.decode().replace('\r', '').splitlines()
print('commit_dash_a_commits_tracked_modification=' + str(git(repo, 'show', 'HEAD:tracked.txt').stdout == b'v3\n'))
print('commit_dash_a_excludes_untracked_from_commit_tree=' + str('brand-new-untracked.txt' not in tree_files))
print('untracked_file_remains_untracked_status_question_marks=' + str('?? brand-new-untracked.txt' in status_lines))

# 3. Clean tree commit fails without --allow-empty; --allow-empty creates new commit on identical tree hash
tree_clean_status = git(repo, 'status', '--porcelain').stdout.decode().replace('?? brand-new-untracked.txt', '').strip()
assert tree_clean_status == '', tree_clean_status
head_before = git(repo, 'rev-parse', 'HEAD').stdout.decode().strip()
r_empty_fail = git(repo, 'commit', '-m', 'should fail nothing staged', check=False)
head_after_fail = git(repo, 'rev-parse', 'HEAD').stdout.decode().strip()
print('no_change_commit_without_allow_empty_fails_HEAD_unchanged=' + str(r_empty_fail.returncode != 0 and head_before == head_after_fail))

r_ae = git(repo, 'commit', '--allow-empty', '-m', 'explicit empty commit', check=False)
head_after_ae = git(repo, 'rev-parse', 'HEAD').stdout.decode().strip()
tree_now = git(repo, 'rev-parse', 'HEAD^{tree}').stdout.decode().strip()
tree_prev = git(repo, 'rev-parse', 'HEAD~1^{tree}').stdout.decode().strip()
print('allow_empty_succeeds_and_creates_new_commit_sha=' + str(r_ae.returncode == 0 and head_after_ae != head_before))
print('allow_empty_tree_hash_identical_to_parent=' + str(tree_now == tree_prev))

# 4. git commit -F - reads commit message from stdin
(repo / 'tracked.txt').write_bytes(b'v4\n')
git(repo, 'add', 'tracked.txt')
stdin_msg = b'Stdin title line\n\nStdin body line 1\nStdin body line 2\n'
r_f = git(repo, 'commit', '-F', '-', input_bytes=stdin_msg)
got_body = git(repo, 'log', '-1', '--format=%B').stdout.decode('utf-8').replace('\r\n', '\n').strip()
print('commit_F_dash_reads_exact_multiline_message_from_stdin=' + str(got_body == stdin_msg.decode().strip()))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
multi_m_raw_message_has_blank_line_paragraphs=True
multi_m_subject_is_first_paragraph=True
multi_m_body_contains_both_paragraphs_not_subject=True
commit_dash_a_commits_tracked_modification=True
commit_dash_a_excludes_untracked_from_commit_tree=True
untracked_file_remains_untracked_status_question_marks=True
no_change_commit_without_allow_empty_fails_HEAD_unchanged=True
allow_empty_succeeds_and_creates_new_commit_sha=True
allow_empty_tree_hash_identical_to_parent=True
commit_F_dash_reads_exact_multiline_message_from_stdin=True
```

![git commit 基础参数实测：多个 -m 段落、-a 不含未跟踪文件、--allow-empty 与 stdin 终端实测输出截图](/images/git-commit-basics-output.png)

前三行把多个 `-m` 的行为展示得很清楚：执行 `git commit -m 'subject line' -m 'paragraph one' -m 'paragraph two'` 后，`git log --format=%B` 输出的完整原始说明里包含 `'subject line\n\nparagraph one\n\nparagraph two'` 连续结构（`multi_m_raw_message_has_blank_line_paragraphs=True`）——每多传一个 `-m`，Git 自动在前面段落末尾补一个空行再拼下一段，不需要自己在引号里写转义换行。同时验证 `%s`（subject 格式符）只取到 `'subject line'` 这一行标题（`multi_m_subject_is_first_paragraph=True`），而 `%b`（body 正文格式符）包含 `paragraph one` 和 `paragraph two` 两段而不含标题（`multi_m_body_contains_both_paragraphs_not_subject=True`）。注意前提是第一段用一句话短标题、细节放进第二个 `-m`——很多人把一大段话直接塞进第一个 `-m` 或混在一行里，导致 `git log --oneline` 一行显示几百字把屏幕撑爆。

第四到六行纠正 `-a` 的广泛误解：已跟踪文件改成 v3 的同时新建一个从未 `git add` 过的 `brand-new-untracked.txt` 文件，然后执行 `git commit -am`：提交里的 `tracked.txt` 确实更新到了 v3（`commit_dash_a_commits_tracked_modification=True`），但是查看这次提交的树对象文件名列表 `git ls-tree --name-only HEAD`，**里面没有 `brand-new-untracked.txt`**（`commit_dash_a_excludes_untracked_from_commit_tree=True`），而且 `git status --porcelain` 里这个文件依然显示为 `'?? brand-new-untracked.txt'` 未跟踪状态（`untracked_file_remains_untracked_status_question_marks=True`）！结论一句话：**`commit -a` 只会自动 `git add -u`（更新已跟踪文件），不会 `git add .`**——新写的文件第一次加入仓库前永远需要显式 `git add` 一次。

接着四行验证空提交逻辑：确认跟踪工作区干净后，执行不带参数的 `git commit -m ...` 返回非零退出码（没东西可提交）且 `HEAD` 提交哈希保持不变（`no_change_commit_without_allow_empty_fails_HEAD_unchanged=True`）；改用 `git commit --allow-empty -m ...` 后提交成功、生成了一个全新的 commit 哈希（`allow_empty_succeeds_and_creates_new_commit_sha=True`），但 `HEAD^{tree}` 树对象哈希与父提交 `HEAD~1^{tree}` **完全相等**（`allow_empty_tree_hash_identical_to_parent=True`）。这个「哈希变了但快照一模一样」的特征正是理解 Git 提交结构的最好例子：commit 哈希由「父提交指针 + tree 树指针 + 作者/提交者信息 + 提交说明」共同计算，没有文件改动也能成为合法的新提交节点（常用于触发 CI 流水线或标记空里程碑，滥用则会让历史出现无意义噪音节点）。

最后一行验证脚本喂多行提交说明最干净的方式：给 `git commit -F -` 的标准输入传入 UTF-8 字节 `'Stdin title line\n\nStdin body line 1\nStdin body line 2\n'`，提交后用 `--format=%B` 读回完整说明去首尾空白后与原消息字符串**完全相等**（`commit_F_dash_reads_exact_multiline_message_from_stdin=True`）。在 Python 自动化脚本里写多行 release commit 时，`['git', 'commit', '-F', '-']` 配 input=message.encode('utf-8') 完全绕开命令行长度限制、特殊字符转义和引号嵌套问题，比拼 `-m` 字符串可靠得多。

## 常见报错与排查对照

git commit 日常使用与脚本调用常见问题速查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 执行 `git commit -am` 后以为所有新文件都提交了，推到远端后别人拉下来缺文件报错 | `-a` 只自动暂存已跟踪文件的修改，不包含 untracked 新文件 | 新文件先 `git add 路径`（或 `git add -A` 后核对 `git status`），养成提交前 `git status --short` 检查暂存清单的习惯 |
| `git commit` 报 `nothing to commit, working tree clean` 退出码非零，把 CI 脚本弄挂了 | 工作区和索引相对 HEAD 没有改动时 Git 默认拒绝创建无意义重复提交 | 确实需要空提交才显式加 `--allow-empty`；普通脚本里先检查 `git status --porcelain` 是否为空再决定 commit |
| 提交信息第一行特别长或整个提交说明挤在一行，`git log --oneline` 阅读困难 | 标题与正文混写没有空行分段；Git 以第一个空行之前作为 subject 段落 | 用 `git commit -m '简短标题（建议 50 字内）' -m '详细正文说明'` 把标题和正文分开 |
| 在 Python 里用 `-m` 传含中文、换行和双引号的长提交说明出现转义错或乱码 | 命令行字符串转义复杂，Windows 下 Python `text=True` 编码与 Git i18n 编码配置交织 | 改用 `git commit -F -` 并通过 `subprocess.run` 以原始 UTF-8 字节 `input=msg.encode('utf-8')` 传 stdin（参数列表无需 shell） |
| CI 提交代码报 `Please tell me who you are` 或 GPG 签名失败卡住 | 运行环境（如干净 Docker 容器/CI runner）没有配置 `user.name`/`user.email` 或配置了不存在的签名密钥 | 在 CI 步骤里显式 `git config user.name` 和 `user.email`（或单次命令用 `-c user.name=...` 传入）；测试环境确保 `commit.gpgsign=false` |

## 进阶实战：Author 与 Committer 双身份分离、环境日期覆盖与 `--cleanup` 三种说明清洗模式

进阶脚本测试两组进阶但极其实用的 commit 行为。第一组：在子进程 `env` 里同时传入 `GIT_AUTHOR_NAME/EMAIL/DATE`（作者为 Alice、日期为 `2026-01-02T03:04:05+00:00`）与 `GIT_COMMITTER_NAME/EMAIL/DATE`（提交者为 CI Bot、日期为 `2026-12-08T10:20:30+00:00`），提交后读取 `%an`、`%cn`、`%aI`、`%cI` 核对 Git 提交对象里确实分开保存作者与提交者两套身份和两套时间戳。第二组：准备一个含 `#` 注释行和行尾三个空格的提交说明文件，分别用 `--cleanup=strip`、`--cleanup=verbatim`、`--cleanup=whitespace` 配合 `-F`（绝对路径文件参数）提交三次，用 `git log --format=%B` 检查三种模式对 `#` 行与行尾空格的不同保留/清理结果。

```python
import subprocess, pathlib, os

env = dict(os.environ)
env['GIT_CONFIG_NOSYSTEM'] = '1'
env['GIT_CONFIG_GLOBAL'] = str(pathlib.Path.cwd() / '.gitconfig-sandbox')

def git(cwd, *args, env_extra=None, check=True):
    e = dict(env)
    if env_extra:
        e.update(env_extra)
    r = subprocess.run(['git', *args], cwd=cwd, env=e, capture_output=True)
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed: {r.stderr.decode("utf-8", "replace")}')
    return r

repo = pathlib.Path('repo')
git('.', 'init', '-b', 'main', 'repo')
for k, v in [('user.name','Local Tester'),('user.email','local@example.com'),('commit.gpgsign','false')]:
    git(repo, 'config', k, v)

(repo / 'f.txt').write_bytes(b'1\n')
git(repo, 'add', '.')
git(repo, 'commit', '-m', 'base')

(repo / 'f.txt').write_bytes(b'2\n')
git(repo, 'add', '.')
ident_env = {
    'GIT_AUTHOR_NAME': 'Alice Author',
    'GIT_AUTHOR_EMAIL': 'alice@example.com',
    'GIT_AUTHOR_DATE': '2026-01-02T03:04:05+00:00',
    'GIT_COMMITTER_NAME': 'CI Bot Committer',
    'GIT_COMMITTER_EMAIL': 'bot@example.com',
    'GIT_COMMITTER_DATE': '2026-12-08T10:20:30+00:00',
}
git(repo, 'commit', '-m', 'author committer test', env_extra=ident_env)
an = git(repo, 'log', '-1', '--format=%an').stdout.decode().strip()
cn = git(repo, 'log', '-1', '--format=%cn').stdout.decode().strip()
ai = git(repo, 'log', '-1', '--format=%aI').stdout.decode().strip()
ci = git(repo, 'log', '-1', '--format=%cI').stdout.decode().strip()
print('author_name_exact=' + str(an == 'Alice Author'))
print('committer_name_exact=' + str(cn == 'CI Bot Committer'))
print('author_iso_utc_with_Z_suffix=' + ai)
print('committer_iso_utc_with_Z_suffix=' + ci)
print('author_and_committer_iso_exact_Z_strings=' + str(ai == '2026-01-02T03:04:05Z' and ci == '2026-12-08T10:20:30Z'))

msg_txt = '# leading hash comment line\nSubject real line\n\nBody line   \n'
msg_file = (repo / 'msg-source.txt').resolve()
msg_file.write_bytes(msg_txt.encode('utf-8'))

for mode in ['strip', 'verbatim', 'whitespace']:
    (repo / 'f.txt').write_bytes(f'content for {mode}\n'.encode())
    git(repo, 'add', 'f.txt')
    git(repo, 'commit', '-F', str(msg_file), f'--cleanup={mode}')
    m_txt = git(repo, 'log', '-1', '--format=%B').stdout.decode()
    print(f'cleanup_{mode}_has_hash_line=' + str('# leading hash comment line' in m_txt) + ' has_trailing_3spaces=' + str('Body line   ' in m_txt))

total_c = int(git(repo, 'rev-list', '--count', 'HEAD').stdout.decode().strip())
print('total_commits_after_cleanup_3_runs=' + str(total_c))
assert total_c == 5
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
author_name_exact=True
committer_name_exact=True
author_iso_utc_with_Z_suffix=2026-01-02T03:04:05Z
committer_iso_utc_with_Z_suffix=2026-12-08T10:20:30Z
author_and_committer_iso_exact_Z_strings=True
cleanup_strip_has_hash_line=False has_trailing_3spaces=False
cleanup_verbatim_has_hash_line=True has_trailing_3spaces=True
cleanup_whitespace_has_hash_line=True has_trailing_3spaces=False
total_commits_after_cleanup_3_runs=5
```

第一组把 Git 提交对象里「作者（author）」和「提交者（committer）」两栏完全分开保存的事实验证得清清楚楚：给环境分别设 `GIT_AUTHOR_*`（Alice Author，`2026-01-02`）与 `GIT_COMMITTER_*`（CI Bot Committer，`2026-12-08`）后提交，读回的 `an` 精确为 Alice Author（`author_name_exact=True`）、`cn` 精确为 CI Bot Committer（`committer_name_exact=True`）；时间字段 `%aI`（author date ISO 严格格式）输出 `'2026-01-02T03:04:05Z'`（`author_iso_utc_with_Z_suffix` 字段原样打印），`%cI` 输出 `'2026-12-08T10:20:30Z'`（`committer_iso_utc_with_Z_suffix` 字段），两个精确字符串与预期 `'...Z'` 形式完全相等（`author_and_committer_iso_exact_Z_strings=True`）。

这里有两个细节值得记住：一是 `%aI`/`%cI`（大写 I 代表 strict ISO 8601 格式）在遇到 UTC 零偏移时输出的是 **`Z` 后缀**而不是 `+00:00`（一开始测试时我们按直觉写 `+00:00` 比较返回 False，看到真实输出才发现是 `Z`——这就是先实测再下结论的好处）；二是 author 与 committer 分离正是 `git rebase` 和 `git cherry-pick` 正常工作的基础——你三年前写的代码被同事今年 cherry-pick 进主线时，**author 保留你的名字和三年前原创时间，committer 记录同事的名字和今天合入的时间**，用 `git log --format=fuller` 能同时看到这两组信息。

第二组把 `--cleanup` 三种模式的差异精确到每个字符测出来（脚本里的 `-F` 文件参数特意传了 `.resolve()` 绝对路径——顺带说一句测试经验：相对路径 `repo/msg.txt` 传给 cwd=repo 的子进程会被 Git 解析成 `repo/repo/msg.txt` 找不到文件，子进程参数给绝对路径最稳）：
- `--cleanup=strip`：把 `# leading hash comment line` 注释行删掉，行尾空格也清理掉——输出 `has_hash_line=False`、`has_trailing_3spaces=False`（`cleanup_strip_has_hash_line=False` 行内记录两个 False）；
- `--cleanup=verbatim`：**原样保留一字不动**——hash 注释行还在（`True`），行尾三个空格也还在（`True`）（`cleanup_verbatim_has_hash_line=True` 同行记录两个 True）；
- `--cleanup=whitespace`：去掉行尾多余空格但**保留 `#` 开头的行**——`has_hash_line=True` 而 `has_trailing_3spaces=False`（`cleanup_whitespace_has_hash_line=True` 同行记录 `True` 和 `False`）。

所以如果你的提交说明模板或脚本通过 `-F` 传文件，里面写了 `# 注释说明` 希望提交前自动删掉，就用 `--cleanup=strip`；如果你的代码片段或 markdown 说明里真的包含行首 `#`（比如展示 Python 注释或 markdown 一级标题）**不想被当注释删掉**，就不要用 strip，改用 `verbatim` 或 `whitespace`——否则代码块里的 `#` 行会被当注释悄悄抹掉！最后核对三次 cleanup 提交后总提交数精确为 `5`（基础 1 + author 测试 1 + 三次 cleanup 共 5，`total_commits_after_cleanup_3_runs=5`）。

## 注意事项与适用边界

- 默认情况下只有「用编辑器打开编辑过的提交说明」Git 才默认用 `strip` 清理注释；而 `-m` 或非编辑器 `-F` 场景默认是 `whitespace`（保留 `#` 字符行、只清尾部空白）——不要默认所有 `-F` 都会自动删 `#` 行，需要删就显式传 `--cleanup=strip`
- `git commit -a` 只对已跟踪文件有效；在包含新目录新文件的 feature 分支日常开发里，最稳的习惯是先 `git add` 指定文件或 `git add -p` 逐块挑选暂存，然后普通 `git commit -m`，避免 `-am` 顺手把不想提交的本地调试改动带进去
- `GIT_AUTHOR_DATE` / `GIT_COMMITTER_DATE` 环境变量支持多种日期格式（ISO8601、RFC2822、Unix 时间戳加偏移等），建议统一用带明确时区偏移的 ISO 8601（如 `'2026-12-08T10:20:30+08:00'`）避免本地时区歧义
- 钩子（pre-commit / commit-msg）在 `git commit` 时默认会运行并可能修改提交内容或拒绝提交（本站其他文章有 Git hooks 专门实测）；本文所有测试仓库都未安装任何自定义钩子

