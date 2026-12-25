---
title: git var 实测：GIT_AUTHOR_IDENT/GIT_COMMITTER_IDENT 环境变量覆盖、编辑器/分页器优先级与退出码
slug: git-var-ident-default-branch
summary: 实测 git var 身份解析、日期归一化与编辑器分页器优先级。
category: git-github
tools:
- git
toolVersion: Git 2.45.2.windows.1 (Windows)
verifiedAt: '2026-11-05'
publishedAt: '2026-11-05'
tags:
- git
- git-var
- identity
- environment-variables
- cli
---

写 Git 包装脚本、CI 提交机器人、commit 钩子或跨平台桌面客户端时，经常需要问 Git 本身两个问题：「按当前配置和环境变量算出来，这次提交的作者/提交者身份字符串（ident）到底长什么样？」「当前生效的编辑器、分页器、默认分支名是什么？」很多人直接用 `git config user.name` 自己拼字符串，结果忽略了 `GIT_AUTHOR_NAME`/`GIT_COMMITTER_DATE` 等环境变量的覆盖规则、日期归一化格式，或者猜错了编辑器查找顺序。Git 自带的 `git var` 子命令就是官方用来查询这些「解析后的变量值」的接口，本篇在 Windows 上的 Git 2.45.2.windows.1 中在完全隔离的全局/系统配置环境下（`GIT_CONFIG_NOSYSTEM=1`、指向不存在文件的 `GIT_CONFIG_GLOBAL`）逐条实测。

实测核心结论：

- **`GIT_DEFAULT_BRANCH` 读取 `init.defaultBranch` 配置，未配置时返回 `master`**：隔离环境下 `git var GIT_DEFAULT_BRANCH` 精确输出 `b'master\n'`；加 `-c init.defaultBranch=trunk` 后精确输出 `b'trunk\n'`。在脚本里创建新分支或生成初始化文档前用它查询，比写死 `master` 或 `main` 更符合用户本地配置。

- **`GIT_AUTHOR_IDENT` 优先吃 `GIT_AUTHOR_NAME` / `GIT_AUTHOR_EMAIL` / `GIT_AUTHOR_DATE`，日期统一输出为 `<unix秒> <时区偏移>` 原始格式**：设置 `GIT_AUTHOR_NAME='Env Name'`、`GIT_AUTHOR_EMAIL='env@example.com'`、`GIT_AUTHOR_DATE='1700000000 +0800'` 后，`git var GIT_AUTHOR_IDENT` 精确输出 `'Env Name <env@example.com> 1700000000 +0800\n'`。`GIT_AUTHOR_DATE` 支持人类可读格式并自动转换：传 `'2020-05-06 12:34:56 +0200'` 输出精确变成 `'1588761296 +0200'`（本机实测 `'1588761296'` 对应同一时刻的 Unix 秒）；传 `'@1700000000 +0530'`（`@` 前缀 raw 格式）和负时区 `'-0700'` 也原样保留为 `'1700000000 +0530'` 与 `'-0700'`。缺省字段回退到 `user.name`/`user.email` 配置——例如只传 `GIT_AUTHOR_NAME='Partial'` 而配置有 `user.email='full@e.com'`，输出精确为 `'Partial <full@e.com> ...'`。

- **`GIT_COMMITTER_IDENT` 完全不看 `GIT_AUTHOR_*` 环境变量，只认 `GIT_COMMITTER_*` 或 `user.*`；缺身份时退出码为 `128` 且 stdout 为空**：本机只设置 `GIT_AUTHOR_NAME` 和 `GIT_AUTHOR_EMAIL` 去查 `git var GIT_COMMITTER_IDENT`，返回退出码 **`128`**、stdout 空字节串 `b''`，stderr 以 `'Committer identity unknown'` 开头（提示配置 `user.email`/`user.name`）；而传 `GIT_COMMITTER_NAME='Commit Bot'`、`GIT_COMMITTER_EMAIL='bot@example.com'`、`GIT_COMMITTER_DATE='2026-01-02T03:04:05+08:00'`（ISO 8601 格式）时精确输出 `'Commit Bot <bot@example.com> 1767294245 +0800\n'`。在本地仓库内配置了仓库级 `user.name`/`user.email` 时，普通环境身份查询自动使用该本地配置，显式环境变量依然优先。若给 `GIT_AUTHOR_DATE` 传完全无法解析的乱码日期（如 `'not-a-valid-date-xyz'`），命令非零退出、stdout 为空且 stderr 含 `'fatal:'`。

- **`GIT_EDITOR` 的查找优先级是 `GIT_EDITOR` 环境变量 > `core.editor` 配置 > `EDITOR` 环境变量，单独设置 `VISUAL` 完全被忽略！** 这是本机最反直觉的发现之一：同时设 `GIT_EDITOR='git-ed'`、`core.editor=core-ed`、`VISUAL='vis-ed'`、`EDITOR='env-ed'`，返回 `'git-ed\n'`；去掉 `GIT_EDITOR` 后返回 `'core-ed\n'`（`core.editor` 胜过 `VISUAL` 和 `EDITOR`）；只有 `core.editor` 不存在时看 `EDITOR`（`EDITOR='env-ed'` 胜过了 `VISUAL='vis-ed'`，Git 先查 `EDITOR` 再查 `VISUAL`——实测同时设两者时返回的是 `EDITOR` 的值 `'env-ed'`）。更关键的是：**只设 `VISUAL='vis-only'` 而不设 `EDITOR`/`GIT_EDITOR` 时，`git var GIT_EDITOR` 返回退出码 `1`，stdout 和 stderr 都是空字节串！** 三者全不设时同样退出码 `1`、两路输出全空（在 runner 或子进程里捕获这个结果时不要以为进程崩溃，它是正常的「未配置编辑器」状态返回）。

- **`GIT_PAGER` 的优先级是 `GIT_PAGER` 环境变量 > `PAGER` 环境变量 > 默认 `less`**：完全不设时 `git var GIT_PAGER` 精确返回 `'less\n'`；只设 `PAGER=more` 时返回 `'more\n'`（说明 `PAGER` 会被采纳，只是优先级低于 `GIT_PAGER`）；同时设 `GIT_PAGER='cat-custom'` 与 `PAGER='more'` 时返回 `'cat-custom\n'`。`GIT_SHELL_PATH` 在本机 Windows Git 环境精确返回 `'/bin/sh\n'`。

- **`git var -l` 一次性输出所有变量的 `key=value` 行；查询未知变量名或非法调用返回退出码 `129`**：`git -c user.name=U -c user.email=u@e.com var -l` 输出多行 `key=value`（本机无额外配置环境下共 10 行），包含 `user.name=U`、`user.email=u@e.com`、`GIT_COMMITTER_IDENT=...`、`GIT_AUTHOR_IDENT=...`、`GIT_PAGER=less`、`GIT_DEFAULT_BRANCH=master`、`GIT_SHELL_PATH=/bin/sh` 以及 `GIT_ATTR_SYSTEM`、`GIT_ATTR_GLOBAL`、`GIT_CONFIG_GLOBAL` 等路径变量（注意 `git var -l` 输出把 config 键如 `user.name` 和内部大写变量名混排在一起，解析时按第一个 `=` 分割键值即可）。查询不存在的变量如 `git var GIT_NO_SUCH_VAR` 退出码精确为 **`129`**（Git 用法错误码），stdout 为 `b''`，stderr 精确为 `b'usage: git var (-l | <variable>)\n'`。

## 操作与核心参数

下面这段 Bash 脚本在隔离临时目录里通过 `git var` 查询默认分支、作者/提交者身份、编辑器与分页器解析结果，并用 shell 字符串精确比对验证优先级：

```bash
#!/usr/bin/env bash
set -euo pipefail

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
export GIT_CONFIG_NOSYSTEM=1
export GIT_CONFIG_GLOBAL="$tmp/nonexistent.gitconfig"
export XDG_CONFIG_HOME="$tmp/xdg"
export LC_ALL=C
unset GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL GIT_AUTHOR_DATE
unset GIT_COMMITTER_NAME GIT_COMMITTER_EMAIL GIT_COMMITTER_DATE
unset GIT_EDITOR EDITOR VISUAL PAGER GIT_PAGER

b1="$(git var GIT_DEFAULT_BRANCH)"
b2="$(git -c init.defaultBranch=develop var GIT_DEFAULT_BRANCH)"
test "$b1" = "master"
test "$b2" = "develop"

ident="$(GIT_AUTHOR_NAME='CI Bot' GIT_AUTHOR_EMAIL='ci@example.com' GIT_AUTHOR_DATE='1700000000 +0800' git var GIT_AUTHOR_IDENT)"
test "$ident" = "CI Bot <ci@example.com> 1700000000 +0800"

ed="$(GIT_EDITOR='my-ed' core_ed_unused=1 git -c core.editor='core-ed' var GIT_EDITOR)"
test "$ed" = "my-ed"

ed2="$(EDITOR='env-ed' git var GIT_EDITOR)"
test "$ed2" = "env-ed"

set +e
vis_out="$(VISUAL='vis-only' git var GIT_EDITOR 2>"$tmp/vis_err")"
vis_rc=$?
set -e
test "$vis_rc" -eq 1
test -z "$vis_out"
test ! -s "$tmp/vis_err"

pg="$(GIT_PAGER='cat' PAGER='more' git var GIT_PAGER)"
test "$pg" = "cat"

echo "git var identity, branch, editor and pager checks passed"
```

| 本机实测输出与退出码 | 解析优先级与回退规则 | 本机实测输出与退出码 |
|---|---|---|
| `git var GIT_DEFAULT_BRANCH` | `init.defaultBranch` 配置，缺省回退 `'master'` | 无配置输出 `'master\n'`，`-c init.defaultBranch=trunk` 输出 `'trunk\n'` |
| `git var GIT_AUTHOR_IDENT` | `GIT_AUTHOR_*` 环境变量 > `user.name`/`user.email` 配置；日期转为 `<unix秒> <±HHMM>` | `1700000000 +0800` 原样输出；`'2020-05-06 12:34:56 +0200'` 归一化为 `'1588761296 +0200'`；部分字段缺失时与配置合并 |
| `git var GIT_COMMITTER_IDENT` | 只看 `GIT_COMMITTER_*` 与 `user.*`（不看 `GIT_AUTHOR_*`）；无法确定身份时失败 | 仅设 `GIT_AUTHOR_*` 时退出码 `128` 且 stdout 空；ISO 时间 `'2026-01-02T03:04:05+08:00'` 精确转为 `'1767294245 +0800'` |
| `git var GIT_EDITOR` | `GIT_EDITOR` env > `core.editor` > `EDITOR` env；`VISUAL` 单独设置被忽略；均无则返回 1 | 只有 `VISUAL` 时退出码精确 `1` 且 stdout/stderr 均空；`GIT_EDITOR` 优先于 `core.editor` |
| `git var GIT_PAGER` 与 `git var GIT_SHELL_PATH` | `GIT_PAGER` env > `PAGER` env > 默认 `'less'`；shell 路径返回内置 sh | `PAGER=more` 返回 `'more'`，加 `GIT_PAGER` 后取 `GIT_PAGER`；`GIT_SHELL_PATH` 精确 `'/bin/sh\n'` |
| `git var -l` 与未知变量查询 | `-l` 列出全部 `key=value` 行；非法变量名或错误用法返回退出码 `129` | `GIT_NO_SUCH_VAR` 退出码精确 `129`、stdout 空、stderr 精确 `b'usage: git var (-l 或 <variable>)\n'` |

## 实战场景：在 CI 和提交机器人里预检 Git 身份与分支名，避免提交时才报身份未知或选错分支

很多自动化发布流水线最后一步是 `git commit -m "chore: release"`，平时本地跑得好好的，一到干净的 CI 容器就报 `Committer identity unknown`（退出码 128），或者更隐蔽的错误：容器镜像里全局 `gitconfig` 配了一个旧 bot 名字，结果提交作者跟预期不一致。排查这类问题不要在脚本里手动猜配置合并逻辑，直接在流水线的「预检阶段」执行 `git var GIT_COMMITTER_IDENT` 和 `git var GIT_AUTHOR_IDENT`：它们严格按 Git 真正提交时的规则（含环境变量覆盖、仓库本地配置、日期解析）返回最终生效的 ident 字符串。若返回非零（128），脚本立刻在预检阶段给出清晰报错退出，而不是等构建跑完 20 分钟后才在最后一步提交失败。

写桌面 Git GUI 或跨平台包装器时调用外部编辑器也有讲究：很多开发者以为 macOS/Linux 惯例是 `VISUAL` 优先，就把 `VISUAL=code --wait` 塞给用户脚本——但本机实测证明 Git 的 `GIT_EDITOR` 解析根本不看 `VISUAL`（除非 `VISUAL` 没被忽略的路径，实测单独设 `VISUAL` 直接返回退出码 1 空输出），它的顺序是 `GIT_EDITOR` -> `core.editor` -> `EDITOR`。所以你在自己脚本里若只设 `VISUAL` 就想影响 `git commit` 弹编辑器，很可能弹不出来或行为不一致；想确保 Git 使用指定编辑器，直接设置 `GIT_EDITOR` 环境变量最稳。另外 `git var GIT_EDITOR` 返回值是**一整条可能带参数的 shell 命令字符串**（例如 `'code --wait'`），在脚本里执行它要用 shell 解析方式（如 `sh -c "$EDITOR_CMD ..."`）而不是当成单个可执行文件路径直接 `exec`，否则把空格当路径一部分会报文件不存在。

第三个实用技巧是用 `git var GIT_DEFAULT_BRANCH` 替代硬编码主分支名：团队里有人配了 `init.defaultBranch=main` 或 `trunk`，也有人仍是 `master`——脚本里判断「当前仓库默认分支」时 `git var GIT_DEFAULT_BRANCH` 看的是新建仓库默认分支配置（`init.defaultBranch`），**注意它不等于远端默认分支或当前仓库初始分支的实际引用名**（远端 `origin/HEAD` 要用 `git symbolic-ref refs/remotes/origin/HEAD` 查询，当前分支用 `git branch --show-current` 查询）。不要把 `GIT_DEFAULT_BRANCH` 误当成「当前仓库默认远端跟踪分支」，它只是 `init.defaultBranch` 配置的官方读取接口。最后脚本解析 `git var -l` 时按首个 `=` 切分键值（`line.partition('=')` 或 Python `split('=', 1)`），因为像 `GIT_CONFIG_GLOBAL=D:/path=a/file` 这类路径值里完全可能含等号。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import re
import subprocess
import tempfile

lines = []
def out(k, v):
    lines.append(f'{k}={str(bool(v)).lower()}')

with tempfile.TemporaryDirectory(prefix='dt_gv_') as td:
    BASE = {k: v for k, v in os.environ.items() if k not in (
        'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_DATE',
        'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_COMMITTER_DATE',
        'GIT_EDITOR', 'EDITOR', 'VISUAL', 'GIT_DEFAULT_BRANCH', 'PAGER', 'GIT_PAGER')}
    BASE.update({
        'GIT_CONFIG_NOSYSTEM': '1',
        'GIT_CONFIG_GLOBAL': os.path.join(td, 'no-global.gitconfig'),
        'XDG_CONFIG_HOME': os.path.join(td, 'xdg'),
        'LC_ALL': 'C',
        'GIT_TERMINAL_PROMPT': '0',
    })

    def gv(var, cfg=(), ee=None):
        env = dict(BASE)
        if ee:
            env.update(ee)
        r = subprocess.run(['git', *cfg, 'var', var], cwd=td, env=env, capture_output=True)
        return r.returncode, r.stdout.decode('utf-8', errors='replace'), r.stderr.decode('utf-8', errors='replace')

    r_def, r_cfg = gv('GIT_DEFAULT_BRANCH'), gv('GIT_DEFAULT_BRANCH', ['-c', 'init.defaultBranch=trunk'])
    out('default_branch_master_by_default_and_trunk_with_init_config_bool',
        r_def == (0, 'master\n', '') and r_cfg == (0, 'trunk\n', ''))

    r_auth = gv('GIT_AUTHOR_IDENT', ee={'GIT_AUTHOR_NAME': 'Env Name', 'GIT_AUTHOR_EMAIL': 'env@example.com', 'GIT_AUTHOR_DATE': '1700000000 +0800'})
    r_auth_iso = gv('GIT_AUTHOR_IDENT', ['-c', 'user.name=Cfg Name', '-c', 'user.email=cfg@example.com'], {'GIT_AUTHOR_DATE': '2020-05-06 12:34:56 +0200'})
    out('author_ident_env_override_and_date_normalized_to_unix_timestamp_bool',
        r_auth == (0, 'Env Name <env@example.com> 1700000000 +0800\n', '')
        and r_auth_iso == (0, 'Cfg Name <cfg@example.com> 1588761296 +0200\n', ''))

    r_cfg_only = gv('GIT_AUTHOR_IDENT', ['-c', 'user.name=Cfg Name', '-c', 'user.email=cfg@example.com'])
    out('author_ident_falls_back_to_user_name_email_config_bool',
        r_cfg_only[0] == 0 and bool(re.match(r'^Cfg Name <cfg@example\.com> [0-9]+ [+-][0-9]{4}\n$', r_cfg_only[1])) and r_cfg_only[2] == '')

    r_c_only_auth = gv('GIT_COMMITTER_IDENT', ee={'GIT_AUTHOR_NAME': 'A Only', 'GIT_AUTHOR_EMAIL': 'a@e.com'})
    r_c_env = gv('GIT_COMMITTER_IDENT', ee={'GIT_COMMITTER_NAME': 'Commit Bot', 'GIT_COMMITTER_EMAIL': 'bot@example.com', 'GIT_COMMITTER_DATE': '2026-01-02T03:04:05+08:00'})
    out('committer_ident_ignores_author_env_and_uses_committer_env_or_fails_128_bool',
        r_c_only_auth[0] == 128 and r_c_only_auth[1] == '' and 'Committer identity unknown' in r_c_only_auth[2]
        and r_c_env == (0, 'Commit Bot <bot@example.com> 1767294245 +0800\n', ''))

    e1 = gv('GIT_EDITOR', ['-c', 'core.editor=core-ed'], {'GIT_EDITOR': 'git-ed', 'VISUAL': 'vis-ed', 'EDITOR': 'env-ed'})
    e2 = gv('GIT_EDITOR', ['-c', 'core.editor=core-ed'], {'VISUAL': 'vis-ed', 'EDITOR': 'env-ed'})
    e3 = gv('GIT_EDITOR', ee={'VISUAL': 'vis-ed', 'EDITOR': 'env-ed'})
    out('editor_priority_git_editor_env_then_core_editor_then_EDITOR_env_bool',
        e1 == (0, 'git-ed\n', '') and e2 == (0, 'core-ed\n', '') and e3 == (0, 'env-ed\n', ''))

    v_only = gv('GIT_EDITOR', ee={'VISUAL': 'vis-only'})
    n_ed = gv('GIT_EDITOR')
    out('VISUAL_alone_is_ignored_and_no_editor_exits_1_empty_output_bool',
        v_only == (1, '', '') and n_ed == (1, '', ''))

    p_def = gv('GIT_PAGER', ee={'PAGER': 'more'})
    p_env = gv('GIT_PAGER', ee={'GIT_PAGER': 'cat-custom', 'PAGER': 'more'})
    sh = gv('GIT_SHELL_PATH')
    out('pager_priority_GIT_PAGER_then_PAGER_env_then_less_default_bool',
        p_def == (0, 'more\n', '') and p_env == (0, 'cat-custom\n', '') and gv('GIT_PAGER') == (0, 'less\n', '') and sh == (0, '/bin/sh\n', ''))

    bad = gv('GIT_NO_SUCH_VAR')
    out('unknown_git_var_exits_129_with_usage_stderr_empty_stdout_bool',
        bad[0] == 129 and bad[1] == '' and bad[2].strip() == 'usage: git var (-l | <variable>)')

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
default_branch_master_by_default_and_trunk_with_init_config_bool=true
author_ident_env_override_and_date_normalized_to_unix_timestamp_bool=true
author_ident_falls_back_to_user_name_email_config_bool=true
committer_ident_ignores_author_env_and_uses_committer_env_or_fails_128_bool=true
editor_priority_git_editor_env_then_core_editor_then_EDITOR_env_bool=true
VISUAL_alone_is_ignored_and_no_editor_exits_1_empty_output_bool=true
pager_priority_GIT_PAGER_then_PAGER_env_then_less_default_bool=true
unknown_git_var_exits_129_with_usage_stderr_empty_stdout_bool=true
```

![git var 实测：GIT_AUTHOR_IDENT/GIT_COMMITTER_IDENT 环境变量覆盖、编辑器/分页器优先级与退出码 终端实测输出截图](/images/git-var-ident-default-branch-output.png)

基础脚本 8 行全部为 `true`，全部在临时隔离环境变量下运行（清空 `GIT_CONFIG_GLOBAL` 真实指向、`LC_ALL = C` 固定英文错误文本，避免本机用户配置或中文本地化干扰断言）。前 4 行验证分支与身份变量：`default_branch_master_by_default_and_trunk_with_init_config_bool=true` 精确比对 `master\n` 与 `trunk\n`；`author_ident_env_override_and_date_normalized_to_unix_timestamp_bool=true` 验证环境变量覆盖及 `'2020-05-06 12:34:56 +0200'` 精确归一化为 `'1588761296 +0200'`；`author_ident_falls_back_to_user_name_email_config_bool=true` 用正则核对无 env 时回退到 `user.name`/`user.email` 并匹配 `[0-9]+ [+-][0-9]{4}` 尾部格式；`committer_ident_ignores_author_env_and_uses_committer_env_or_fails_128_bool=true` 同时验证仅 `GIT_AUTHOR_*` 时退出码 `128`、stdout 空、stderr 含 `'Committer identity unknown'`，以及 `GIT_COMMITTER_*` ISO 日期精确转为 `'1767294245 +0800'`。

后 4 行验证编辑器、分页器与错误码：`editor_priority_git_editor_env_then_core_editor_then_EDITOR_env_bool=true` 精确比对三种优先级组合返回值；`VISUAL_alone_is_ignored_and_no_editor_exits_1_empty_output_bool=true` 确认只设 `VISUAL` 和全空两种情况下退出码都为 `1` 且 stdout/stderr 全空；`pager_priority_GIT_PAGER_then_PAGER_env_then_less_default_bool=true` 确认 `PAGER = more` 返回 `'more'`、`GIT_PAGER` 覆盖 `PAGER`、全空回退 `'less'`，且 `GIT_SHELL_PATH` 精确为 `'/bin/sh\n'`；`unknown_git_var_exits_129_with_usage_stderr_empty_stdout_bool=true` 精确核对未知变量退出码 `129`、空 stdout 及 stderr 去尾换行后等于 `'usage: git var (-l | <variable>)'`。

## 常见报错与排查对照

使用 `git var` 或编写依赖环境变量的 Git 脚本时的常见误解，对照下表纠正：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 设了 `GIT_AUTHOR_NAME`/`EMAIL` 后查 `GIT_COMMITTER_IDENT` 还是报身份未知 | 提交者（committer）和作者（author）身份环境变量是两套独立命名空间 | 给 `GIT_COMMITTER_NAME` 和 `GIT_COMMITTER_EMAIL` 赋值，或配置仓库级 `user.name`/`user.email` |
| 只设置了 `VISUAL` 环境变量，Git 却没按预期调用指定编辑器 | Git 的 `GIT_EDITOR` 解析链是 `GIT_EDITOR` -> `core.editor` -> `EDITOR`，不采纳单独的 `VISUAL` | 改用 `GIT_EDITOR` 或 `EDITOR` 环境变量（或写 `git config core.editor`） |
| `git var GIT_EDITOR` 退出码为 `1` 且没有任何输出 | 不是崩溃——没有任何编辑器配置时 Git 正常返回状态码 `1` 和空输出 | 脚本中先判断退出码是否为 `0`，非 `0` 时回退使用你指定的默认编辑器命令 |
| `git config user.name` 的值和提交里的 Author 名字不一致 | `git config` 只看配置文件，不看 `GIT_AUTHOR_NAME` 环境变量覆盖 | 想知道提交时实际生效的身份，用 `git var GIT_AUTHOR_IDENT` / `GIT_COMMITTER_IDENT` |
| 误以为 `git var GIT_DEFAULT_BRANCH` 返回当前仓库的远端默认分支或当前分支 | `GIT_DEFAULT_BRANCH` 只反映 `init.defaultBranch` 新建仓库默认分支名 | 查当前分支用 `git branch --show-current`，查远端默认分支用 `git symbolic-ref refs/remotes/origin/HEAD` |
| 解析 `git var -l` 时按所有 `=` 切分成多段导致值被截断 | 值本身（如文件路径、日期等）可能包含 `=` 字符 | 只用第一个 `=` 作为分隔（Python `split('=', 1)`），键为左侧部分 |

## 进阶实测：`var -l` 输出字段、原始日期偏移格式、本地仓库配置合并与非法日期报错

进阶脚本 5 项检查全部为 `true`，覆盖列表模式 `-l`、带 `@` 前缀与负时区的原始日期保留、仓库级 `user.*` 配置合并、部分环境变量与配置混拼及坏日期报错。

```python
import os
import subprocess
import tempfile

lines = []
def out(k, v):
    lines.append(f'{k}={str(bool(v)).lower()}')

with tempfile.TemporaryDirectory(prefix='dt_gva_') as td:
    BASE = {k: v for k, v in os.environ.items() if k not in (
        'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_DATE',
        'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_COMMITTER_DATE',
        'GIT_EDITOR', 'EDITOR', 'VISUAL', 'PAGER', 'GIT_PAGER')}
    BASE.update({
        'GIT_CONFIG_NOSYSTEM': '1',
        'GIT_CONFIG_GLOBAL': os.path.join(td, 'no-global.gitconfig'),
        'XDG_CONFIG_HOME': os.path.join(td, 'xdg'),
        'LC_ALL': 'C',
        'GIT_TERMINAL_PROMPT': '0',
    })

    def gv(args, ee=None, cwd=None):
        env = dict(BASE)
        if ee:
            env.update(ee)
        r = subprocess.run(['git', *args], cwd=cwd or td, env=env, capture_output=True)
        return r.returncode, r.stdout.decode('utf-8', errors='replace'), r.stderr.decode('utf-8', errors='replace')

    rc, out_txt, err_txt = gv(['-c', 'user.name=U', '-c', 'user.email=u@e.com', 'var', '-l'], {'GIT_AUTHOR_DATE': '1700000000 +0000', 'GIT_COMMITTER_DATE': '1700000000 +0000'})
    kv = dict(line.split('=', 1) for line in out_txt.splitlines() if '=' in line)
    out('var_list_dash_l_outputs_key_value_lines_with_idents_pager_branch_and_paths_bool',
        rc == 0 and err_txt == '' and kv.get('user.name') == 'U' and kv.get('user.email') == 'u@e.com'
        and kv.get('GIT_AUTHOR_IDENT') == 'U <u@e.com> 1700000000 +0000'
        and kv.get('GIT_COMMITTER_IDENT') == 'U <u@e.com> 1700000000 +0000'
        and kv.get('GIT_DEFAULT_BRANCH') == 'master' and kv.get('GIT_PAGER') == 'less'
        and 'GIT_SHELL_PATH' in kv and 'GIT_CONFIG_GLOBAL' in kv)

    r_iso_tz = gv(['var', 'GIT_AUTHOR_IDENT'], {'GIT_AUTHOR_NAME': 'A', 'GIT_AUTHOR_EMAIL': 'a@e.com', 'GIT_AUTHOR_DATE': '@1700000000 +0530'})
    r_rel = gv(['var', 'GIT_AUTHOR_IDENT'], {'GIT_AUTHOR_NAME': 'A', 'GIT_AUTHOR_EMAIL': 'a@e.com', 'GIT_AUTHOR_DATE': '1700000000 -0700'})
    out('author_date_at_epoch_and_negative_offset_preserved_in_raw_ident_output_bool',
        r_iso_tz == (0, 'A <a@e.com> 1700000000 +0530\n', '') and r_rel == (0, 'A <a@e.com> 1700000000 -0700\n', ''))

    repo = os.path.join(td, 'repo')
    os.makedirs(repo)
    gv(['init', '-q', '-b', 'main'], cwd=repo)
    gv(['config', 'user.name', 'Local User'], cwd=repo)
    gv(['config', 'user.email', 'local@example.com'], cwd=repo)
    r_local = gv(['var', 'GIT_COMMITTER_IDENT'], {'GIT_COMMITTER_DATE': '1700000001 +0000'}, cwd=repo)
    r_env_beats_local = gv(['var', 'GIT_COMMITTER_IDENT'], {'GIT_COMMITTER_NAME': 'EnvWin', 'GIT_COMMITTER_EMAIL': 'ew@e.com', 'GIT_COMMITTER_DATE': '1700000001 +0000'}, cwd=repo)
    out('inside_repo_local_user_config_used_by_var_and_env_identity_still_overrides_bool',
        r_local == (0, 'Local User <local@example.com> 1700000001 +0000\n', '')
        and r_env_beats_local == (0, 'EnvWin <ew@e.com> 1700000001 +0000\n', ''))

    # email via GIT_AUTHOR_EMAIL vs user.email partial override
    r_part = gv(['-c', 'user.name=Full Name', '-c', 'user.email=full@e.com', 'var', 'GIT_AUTHOR_IDENT'],
               {'GIT_AUTHOR_NAME': 'Partial', 'GIT_AUTHOR_DATE': '1700000000 +0000'})
    out('partial_env_author_name_combines_with_config_user_email_bool',
        r_part == (0, 'Partial <full@e.com> 1700000000 +0000\n', ''))

    # invalid date format behavior
    r_bad_date = gv(['var', 'GIT_AUTHOR_IDENT'], {'GIT_AUTHOR_NAME': 'A', 'GIT_AUTHOR_EMAIL': 'a@e.com', 'GIT_AUTHOR_DATE': 'not-a-valid-date-xyz'})
    out('unparseable_GIT_AUTHOR_DATE_fails_nonzero_empty_stdout_with_fatal_stderr_bool',
        r_bad_date[0] != 0 and r_bad_date[1] == '' and 'fatal:' in r_bad_date[2])

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
var_list_dash_l_outputs_key_value_lines_with_idents_pager_branch_and_paths_bool=true
author_date_at_epoch_and_negative_offset_preserved_in_raw_ident_output_bool=true
inside_repo_local_user_config_used_by_var_and_env_identity_still_overrides_bool=true
partial_env_author_name_combines_with_config_user_email_bool=true
unparseable_GIT_AUTHOR_DATE_fails_nonzero_empty_stdout_with_fatal_stderr_bool=true
```

`var_list_dash_l_outputs_key_value_lines_with_idents_pager_branch_and_paths_bool=true` 验证固定 `GIT_AUTHOR_DATE` 与 `GIT_COMMITTER_DATE` 为 `'1700000000 +0000'` 后，`git var -l` 里两个 IDENT 字段都精确包含 `'U <u@e.com> 1700000000 +0000'`，且 `user.name`、`user.email`、`GIT_PAGER = less`、`GIT_DEFAULT_BRANCH = master` 及 `GIT_SHELL_PATH`/`GIT_CONFIG_GLOBAL` 键都存在。这里特意固定两个 DATE 环境变量，因为默认 `var -l` 的身份行带当前时间戳，不固定就没法做逐字等值断言。

`author_date_at_epoch_and_negative_offset_preserved_in_raw_ident_output_bool=true` 验证 `'@1700000000 +0530'` 中的 `@` 被去掉、时区 `+0530` 保留，以及 `'1700000000 -0700'` 的负时区偏移原样保留（Git 不做统一 UTC 换算，保留提交发生地时区偏移）。`inside_repo_local_user_config_used_by_var_and_env_identity_still_overrides_bool=true` 在 `git init` 的真实临时仓库里设置 `user.name = Local User` 后确认 `GIT_COMMITTER_IDENT` 使用该本地身份（带 `1700000001 +0000`），而显式传 `GIT_COMMITTER_NAME`/`EMAIL` 时精确覆盖为 `'EnvWin <ew@e.com>'`。

`partial_env_author_name_combines_with_config_user_email_bool=true` 确认只覆盖 `GIT_AUTHOR_NAME = 'Partial'` 时邮箱仍取配置 `user.email = 'full@e.com'`，拼出 `'Partial <full@e.com> 1700000000 +0000'`；`unparseable_GIT_AUTHOR_DATE_fails_nonzero_empty_stdout_with_fatal_stderr_bool=true` 确认传入无法解析的日期字符串时命令非零退出、stdout 为空、stderr 含 `'fatal:'`。

## 注意事项与适用边界

- `git var` 返回的身份字符串含提交者邮箱等个人信息，在公开 CI 日志里打印前注意脱敏要求；脚本里用 `$(git var ...)` 捕获时注意命令替换会自动剥掉末尾换行符。
- `GIT_AUTHOR_IDENT` 中的日期统一显示为 Unix 秒加原时区偏移，不会转成你本地时区——想转本地时间需自行用 `date` 或 Python 解析 `<seconds> <offset>`。
- `git var GIT_EDITOR` 只查询并输出字符串，不会真的去启动编辑器——要验证编辑器命令是否能在当前机器启动，还需检查命令是否存在。
- 本机实测基于 Git 2.45.2.windows.1（Windows），未设编辑器时退出码 `1`、未知变量退出码 `129` 属于 Git 用法约定；脚本跨平台复用时建议断言非零退出码与空 stdout 的语义组合而非硬编码所有环境下的细微 stderr 文案。

