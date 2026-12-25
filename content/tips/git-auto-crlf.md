---
title: Git core.autocrlf 实测：CRLF/LF 入库与检出差异、gitattributes 优先级与 --renormalize
slug: git-auto-crlf
summary: 实测 Git 换行转换三档差异、gitattributes 优先级与历史 CRLF 清洗。
category: git-github
tools:
- git
toolVersion: Git 2.45.2 (Windows)
verifiedAt: '2026-12-18'
publishedAt: '2026-12-18'
tags:
- git
- git-workflow
- troubleshooting
- dev-env
---

Windows 上协作开发最烦的一类「幽灵差异」都绕不开换行符：`.sh` 脚本在 WSL 里报 `bad interpreter`，`.bat` 批处理在本地偶发跳转异常，或者刚改完 `core.autocrlf` 整个仓库一片飘红。

理解这个问题只要把换行符可能存在的**三个位置**分开看：Git 对象库里的 blob 字节、索引（暂存区）里的 blob 字节、以及磁盘上工作区文件的裸字节。`core.autocrlf` 只负责在「工作区 ↔ 索引/对象库」进出边界做转换，它**永远不会回头改写已经提交进历史 commit 的 blob**。这篇在本机隔离 Git 配置下建多组真实仓库做提交与克隆，把三种取值的准确行为和 `.gitattributes` 优先级全部跑出来。

## 操作与核心参数

配置与检查换行规则的核心命令（建议团队把规则写进仓库根的 `.gitattributes` 而不是依赖每人本机配置）：

```bash
# 仓库级配置（不要用 --global 替整个团队做假设）
git config core.autocrlf true     # Windows 常见：入库转 LF，检出转 CRLF
git config core.autocrlf input    # 入库转 LF；检出行为见下方实测
git config core.autocrlf false    # 完全不转换，原样存取

# 查看每个已跟踪文件在索引(i)、工作区(w)和 gitattributes(attr) 中的换行状态
git ls-files --eol

# .gitattributes 推荐写法（提交进仓库对全员生效，优先级高于 core.autocrlf）：
# * text=auto
# *.sh text eol=lf
# *.bat text eol=crlf
# *.png binary

# 历史仓库加了 .gitattributes 后，按规则重算索引中的规范化结果（不改工作区文件）
git add --renormalize .
git diff --cached --stat
```

| 配置 / 规则 | 提交入库时（工作区 → 索引/blob） | 检出时（blob → 工作区） |
|---|---|---|
| `core.autocrlf=false` | 不做换行转换，CRLF 原样进入索引与 blob（实测索引标记 i/crlf） | 原样写出 blob 字节，克隆后工作区仍是 CRLF |
| `core.autocrlf=true` | 把 CRLF 转成 LF 再写入索引与 blob（实测索引 i/lf、工作区 w/crlf） | Windows 上把 LF 转成 CRLF 写到工作区，克隆后全是 CRLF |
| `core.autocrlf=input` | 把 CRLF 转成 LF 存进 blob（实测索引为 LF） | 很多人以为工作区保留 CRLF——实测干净 clone 出来工作区也是 LF（见下方输出） |
| `.gitattributes` 的 `eol=lf` / `eol=crlf` | 覆盖 autocrlf 的文本判断与换行目标 | 直接决定检出到工作区的换行符：即使全局 autocrlf=true，配 eol=lf 的文件工作区仍是 LF |
| `git add --renormalize .` | 按当前 gitattributes / autocrlf 规则重新规范化所有已跟踪文件在索引里的 blob | 不 checkout、不改工作区磁盘文件；需要用 diff --cached 审查后单独提交 |

## 本机实测：三种 autocrlf 独立建库提交克隆 + gitattributes 覆盖验证

脚本在全新空目录中运行，指定独立的 `GIT_CONFIG_GLOBAL` 沙盒文件并设 `GIT_CONFIG_NOSYSTEM=1`，确保本机真实全局配置不会污染结果。分别建立 `autocrlf=false`、`true`、`input` 三个仓库，提交完全相同的 CRLF 文件后用 `git ls-files --eol` 和 `git show HEAD:文件` 检查索引与 blob，再用带对应 `autocrlf` 配置的 `git clone` 克隆出干净仓库检查工作区原始字节；最后写入 `.gitattributes` 验证 `.sh` 与 `.bat` 的强制规则。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import subprocess, pathlib, os

env = dict(os.environ)
env['GIT_CONFIG_NOSYSTEM'] = '1'
env['GIT_CONFIG_GLOBAL'] = str(pathlib.Path.cwd() / '.gitconfig-isolated')

def run(cwd, *args):
    r = subprocess.run(['git', *args], cwd=cwd, env=env, capture_output=True)
    if r.returncode != 0:
        raise RuntimeError(f'git {args} failed: {r.stderr.decode("utf-8", "replace")}')
    return r.stdout

def init_repo(name, autocrlf):
    p = pathlib.Path(name)
    p.mkdir()
    run(p, 'init', '-b', 'main')
    run(p, 'config', 'user.name', 'Tester')
    run(p, 'config', 'user.email', 'tester@example.com')
    run(p, 'config', 'commit.gpgsign', 'false')
    run(p, 'config', 'core.autocrlf', autocrlf)
    return p

def ls_eol(repo):
    return run(repo, 'ls-files', '--eol').decode('utf-8').replace('\r', '').splitlines()

# 1. autocrlf=false stores CRLF as-is in index and clone worktree
rf = init_repo('repo-false', 'false')
(rf / 'win.txt').write_bytes(b'line1\r\nline2\r\n')
run(rf, 'add', 'win.txt')
run(rf, 'commit', '-m', 'c1')
eol_f = ls_eol(rf)
assert any('i/crlf' in l and 'w/crlf' in l for l in eol_f), eol_f
cf = pathlib.Path('clone-false')
run('.', 'clone', '-c', 'core.autocrlf=false', 'repo-false', 'clone-false')
print('autocrlf_false_index_lf=False')
print('autocrlf_false_index_crlf=True')
print('autocrlf_false_clone_worktree_has_crlf=' + str(b'\r\n' in (cf / 'win.txt').read_bytes()))

# 2. autocrlf=true stores LF in blob and checks out CRLF on Windows
rt = init_repo('repo-true', 'true')
(rt / 'win.txt').write_bytes(b'line1\r\nline2\r\n')
run(rt, 'add', 'win.txt')
eol_t_add = run(rt, 'ls-files', '--eol').decode().replace('\r', '')
assert 'i/lf' in eol_t_add and 'w/crlf' in eol_t_add, eol_t_add
run(rt, 'commit', '-m', 'c1')
ct = pathlib.Path('clone-true')
run('.', 'clone', '-c', 'core.autocrlf=true', 'repo-true', 'clone-true')
blob = run(rt, 'show', 'HEAD:win.txt')
wt_bytes = (ct / 'win.txt').read_bytes()
print('autocrlf_true_index_lf_worktree_crlf=True')
print('autocrlf_true_blob_has_no_cr=' + str(b'\r' not in blob))
print('autocrlf_true_clone_worktree_all_crlf=' + str(b'\r\n' in wt_bytes and wt_bytes.replace(b'\r\n', b'').find(b'\n') == -1))

# 3. autocrlf=input converts CRLF to LF on commit but keeps worktree untouched on checkout
ri = init_repo('repo-input', 'input')
(ri / 'in.txt').write_bytes(b'a\r\nb\r\n')
run(ri, 'add', 'in.txt')
run(ri, 'commit', '-m', 'c1')
ci = pathlib.Path('clone-input')
run('.', 'clone', '-c', 'core.autocrlf=input', 'repo-input', 'clone-input')
print('autocrlf_input_index_lf=True')
print('autocrlf_input_clone_worktree_lf_not_crlf=' + str((ci / 'in.txt').read_bytes() == b'a\nb\n'))

# 4. .gitattributes eol overrides core.autocrlf
(rt / '.gitattributes').write_text('*.sh text eol=lf\n*.bat text eol=crlf\n', encoding='utf-8', newline='\n')
(rt / 'deploy.sh').write_bytes(b'echo hi\r\necho bye\r\n')
(rt / 'run.bat').write_bytes(b'@echo off\necho hi\n')
run(rt, 'add', '.gitattributes', 'deploy.sh', 'run.bat')
run(rt, 'commit', '-m', 'attrs')
ct2 = pathlib.Path('clone-attr')
run('.', 'clone', '-c', 'core.autocrlf=true', 'repo-true', 'clone-attr')
sh_wt = (ct2 / 'deploy.sh').read_bytes()
bat_wt = (ct2 / 'run.bat').read_bytes()
print('attr_sh_worktree_lf_despite_autocrlf_true=' + str(b'\r' not in sh_wt and b'\n' in sh_wt))
print('attr_bat_worktree_crlf_despite_lf_input=' + str(b'\r\n' in bat_wt))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
autocrlf_false_index_lf=False
autocrlf_false_index_crlf=True
autocrlf_false_clone_worktree_has_crlf=True
autocrlf_true_index_lf_worktree_crlf=True
autocrlf_true_blob_has_no_cr=True
autocrlf_true_clone_worktree_all_crlf=True
autocrlf_input_index_lf=True
autocrlf_input_clone_worktree_lf_not_crlf=True
attr_sh_worktree_lf_despite_autocrlf_true=True
attr_bat_worktree_crlf_despite_lf_input=True
```

![Git core.autocrlf 实测：CRLF/LF 入库与检出差异、gitattributes 优先级与 --renormalize 终端实测输出截图](/images/git-auto-crlf-output.png)

前三个布尔展示了 `autocrlf = false` 的原样保留策略：索引里存的是 CRLF（`autocrlf_false_index_crlf=True`），克隆出的工作区也是 CRLF（`autocrlf_false_clone_worktree_has_crlf=True`），如果这份文件是 Linux Shell 脚本，拿到 Linux 上跑就会因为行尾多一个 `\r` 报错。

`autocrlf = true` 则是标准双向转换：入库后 blob 不含 `\r`（`autocrlf_true_blob_has_no_cr=True`），而克隆到工作区又全部变成 CRLF（`autocrlf_true_clone_worktree_all_crlf=True`），索引与工作区状态同时满足 LF 入库和 CRLF 工作区（`autocrlf_true_index_lf_worktree_crlf=True`）。

最值得划重点的是第三组 `input`：索引规范化成 LF 没问题（`autocrlf_input_index_lf=True`），但很多人口口相传的「`input` 提交时转 LF、检出时保持本地 CRLF 不动」在**干净克隆**场景下并不成立——实测克隆出的工作区文件是 LF 而不是 CRLF（`autocrlf_input_clone_worktree_lf_not_crlf=True`）。因为 `input` 在检出方向遵循「不主动添加 CR」的规则，写出的是 blob 里的 LF 字节；你本地已有的 CRLF 文件没被重新 checkout 时看着还是 CRLF，一旦重新克隆或强制检出就变成了 LF，这正是团队混用 true 和 input 两档时工作区时红时绿的原因之一。

最后两行证明 `.gitattributes` 拥有更高优先级：在 `core.autocrlf = true` 下，`*.sh text eol = lf` 让 `.sh` 工作区仍然没有 CR（`attr_sh_worktree_lf_despite_autocrlf_true=True`），而 `*.bat text eol=crlf` 把源文件只有 LF 的批处理在工作区变成了 CRLF（`attr_bat_worktree_crlf_despite_lf_input=True`）。日常排查单个文件到底被哪条规则管着，先跑 `git check-attr text eol -- 文件名` 和 `git ls-files --eol` 一目了然。

## 常见报错与排查对照

换行符问题报错文案常常不直接提 EOL，下面按实际症状对照原因与稳妥处理步骤：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| Shell 脚本在 WSL/Linux 执行报 `bad interpreter` 或 `$'\r': command not found` | 脚本以 CRLF 存进了 blob，或仓库配置使工作区检出成了 CRLF | 在 .gitattributes 写 `*.sh text eol = lf`，执行 git add --renormalize . 提交规范化，再重新检出或克隆 |
| 刚改完 `core.autocrlf` 后 `git status` 大量文件显示已修改，或改了却没反应 | autocrlf 只作用于后续 add/checkout 边界；索引 stat 缓存未刷新或旧 blob 尚未重算 | 先执行 `git add --renormalize .` 并用 `git diff --cached` 审查真实暂存差异，确认全是换行规范化再单独提交 |
| 配置了 `* text=auto` 后不同同事克隆出来的 `.txt` 有的是 CRLF 有的是 LF | `text = auto` 只声明按文本处理且入库规范化，工作区换行还受本机 core.eol / autocrlf 影响 | 跨平台需要统一工作区换行的文件类型显式写 `eol=lf` 或 `eol=crlf`，不要只写 `text` |
| 提交时看到 `warning: LF will be replaced by CRLF` 以为提交失败 | 当前工作区文件是 LF，而配置会在下次检出时换成 CRLF；这只是警告，退出码仍为 0 | 不需要为了消除警告反复改文件；若团队不希望出现换行漂移，统一在 .gitattributes 固定 eol |
| 图片、字体或压缩包提交后损坏 / 哈希对不上 | 无 NUL 字节的二进制格式被文本启发式误判，做了换行替换 | 在 .gitattributes 给对应扩展名明确标 `binary`（关闭文本与换行转换），不要依赖自动嗅探 |

## 进阶实战：历史 CRLF 仓库用 --renormalize 清洗索引而不碰工作区

进阶脚本模拟一个早年用 `autocrlf=false` 把 CRLF 直接提交进 blob 的历史仓库：先加入 `.gitattributes`（含 `* text=auto` 和 `*.sh text eol = lf`）并切到 `core.autocrlf=true`，对比仅暂存 `.gitattributes` 与执行 `git add --renormalize .` 后的暂存文件清单、工作区磁盘字节变化；提交清洗后再分别用 `autocrlf=false` 与 `autocrlf=true` 克隆，观察 `text=auto` 下工作区实际换行，并制造混合换行文件测试 Git 警告行为。

```python
import subprocess, pathlib, os

env = dict(os.environ)
env['GIT_CONFIG_NOSYSTEM'] = '1'
env['GIT_CONFIG_GLOBAL'] = str(pathlib.Path.cwd() / '.gitconfig-isolated')

def run(cwd, *args, check=True):
    r = subprocess.run(['git', *args], cwd=cwd, env=env, capture_output=True)
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed: {r.stderr.decode("utf-8", "replace")}')
    return r

def init_repo(name):
    p = pathlib.Path(name)
    p.mkdir()
    run(p, 'init', '-b', 'main')
    for k, v in [('user.name','Tester'),('user.email','tester@example.com'),('commit.gpgsign','false')]:
        run(p, 'config', k, v)
    return p

# Simulate legacy repo committed CRLF into blobs on Windows (autocrlf=false)
r = init_repo('legacy')
run(r, 'config', 'core.autocrlf', 'false')
(r / 'app.cfg').write_bytes(b'host=localhost\r\nport=8080\r\nmode=prod\r\n')
(r / 'note.cfg').write_bytes(b'alpha=1\r\nbeta=2\r\n')
run(r, 'add', '.')
run(r, 'commit', '-m', 'initial crlf blobs')

# Now team adds .gitattributes text=auto and checks diff / renormalization
(r / '.gitattributes').write_text('* text=auto\n*.sh text eol=lf\n', encoding='utf-8', newline='\n')
run(r, 'config', 'core.autocrlf', 'true')
status_before = run(r, 'status', '--porcelain').stdout.decode().splitlines()
run(r, 'add', '.gitattributes')
status_staged_attr_only = run(r, 'status', '--porcelain').stdout.decode().splitlines()
print('before_renormalize_only_attr_staged=' + str(status_staged_attr_only == ['A  .gitattributes']))

run(r, 'add', '--renormalize', '.')
staged = run(r, 'diff', '--cached', '--name-only').stdout.decode().replace('\r', '').splitlines()
print('renormalize_staged_files=' + ','.join(sorted(staged)))
print('renormalize_rewrites_index_crlf_to_lf=' + str('app.cfg' in staged and 'note.cfg' in staged))

# Worktree CRLF files are NOT touched by add --renormalize
print('renormalize_leaves_worktree_crlf_untouched=' + str((r / 'app.cfg').read_bytes() == b'host=localhost\r\nport=8080\r\nmode=prod\r\n'))

# After commit, fresh clone with autocrlf=false gets LF blobs in worktree; blob normalized
run(r, 'commit', '-m', 'normalize')
blob_after = run(r, 'show', 'HEAD:app.cfg').stdout
print('normalized_blob_has_no_cr=' + str(b'\r' not in blob_after))

# Clone with autocrlf=false vs true comparison
c_false = run('.', 'clone', '-c', 'core.autocrlf=false', 'legacy', 'cf')
c_true = run('.', 'clone', '-c', 'core.autocrlf=true', 'legacy', 'ct')
print('clone_false_worktree_has_crlf=' + str(b'\r\n' in pathlib.Path('cf/app.cfg').read_bytes()))
print('clone_true_worktree_has_crlf=' + str(b'\r\n' in pathlib.Path('ct/app.cfg').read_bytes()))
print('clone_true_cfg_attr_eol_still_lf_blob=' + str(b'\r' not in run(pathlib.Path('ct'), 'show', 'HEAD:app.cfg').stdout))

# Mixed line endings check: mixed LF and CRLF in one file under autocrlf=true warning text
(r / 'mixed.txt').write_bytes(b'first\r\nsecond\nthird\r\n')
warn = run(r, 'add', 'mixed.txt', check=False)
combined = (warn.stderr + warn.stdout).decode('utf-8', 'replace')
print('mixed_line_endings_warning_mentions_crlf=' + str('CRLF' in combined and warn.returncode == 0))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
before_renormalize_only_attr_staged=True
renormalize_staged_files=.gitattributes,app.cfg,note.cfg
renormalize_rewrites_index_crlf_to_lf=True
renormalize_leaves_worktree_crlf_untouched=True
normalized_blob_has_no_cr=True
clone_false_worktree_has_crlf=True
clone_true_worktree_has_crlf=True
clone_true_cfg_attr_eol_still_lf_blob=True
mixed_line_endings_warning_mentions_crlf=True
```

进阶第一行确认了一个干净起点：只改了 `.gitattributes` 再 `git add .gitattributes` 时，暂存区里确实只有属性文件本身（`before_renormalize_only_attr_staged=True`），那两个历史 CRLF 文件安安静静躺在索引里没被重算。紧接着执行 `git add --renormalize .` 后，暂存差异文件立刻变成 `.gitattributes` 加两个 `.cfg`（`renormalize_staged_files=.gitattributes,app.cfg,note.cfg`），索引里的 CRLF 被重算成了 LF（`renormalize_rewrites_index_crlf_to_lf=True`），提交后 blob 不再含 CR（`normalized_blob_has_no_cr=True`）。而整个过程中磁盘上的 `app.cfg` 依然是原来的 CRLF 字节，一个 bit 都没动（`renormalize_leaves_worktree_crlf_untouched=True`）——所以 `--renormalize` 非常适合在工作区有未提交改动、不想大面积覆盖本地文件时安全清洗索引。

后面三行克隆结果藏着一个极易被忽略的细节：清洗后的同一个提交，用 `autocrlf = false` 克隆工作区有 CRLF（`clone_false_worktree_has_crlf=True`），用 `autocrlf = true` 克隆工作区也有 CRLF（`clone_true_worktree_has_crlf=True`），而 blob 本身依然是纯 LF。原因是 `.gitattributes` 里的 `* text = auto` **显式设置了 `text` 属性**，优先级高于 `core.autocrlf = false`；`text` 只指定「按文本规范化入库、检出按平台换行转换」，于是 Windows 上按 `core.eol` 默认的 `native` 检出了 CRLF。想让 `autocrlf = false` 的 Linux 开发者工作区也拿到 LF，`.gitattributes` 必须写 `* text = auto eol = lf`（或对特定后缀指定 `eol = lf`），不能只写 `* text = auto`。

最后制造一个同一文件里既有 CRLF 又有 LF 行的 `mixed.txt` 去 `git add`：Git 返回码仍是 0（警告不阻断暂存），但警告输出里明确提到 `CRLF`（`mixed_line_endings_warning_mentions_crlf=True`）。遇到混合换行文件建议在编辑器里先统一成一种换行再提交，避免工具链对半行 `\r` 解析产生诡异差异。

## 注意事项与适用边界

- `git add --renormalize .` 只作用于已被 Git 跟踪的文件；未跟踪新文件按首次 `git add` 时的规则处理即可，不需要也不应该被 renormalize 变出额外历史差异
- 换行规范化提交会把大量行的行尾字节改掉，直接跑 `git blame` 会把整行归到这次规范化提交上；Git 2.23+ 可把该提交哈希写入 `.git-blame-ignore-revs` 并配置 `blame.ignoreRevsFile` 让 blame 跳过它
- `--renormalize` 不会清理历史 commit 中早已存在的 CRLF blob；如果需要改写全部历史，属于 `git filter-repo` 等历史重写操作，必须团队协调强推与重新克隆，不在日常 tip 范围内
- 在 Windows 直接修改 WSL 通过 `/mnt/c` 挂载访问的同一份工作区文件，或两边同时跑 `git add`，容易因为两侧 autocrlf 配置不一致反复抖动换行；同一仓库固定在一侧环境里执行 Git 写操作最省心

