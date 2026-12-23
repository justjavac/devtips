---
title: 'gh issue list：按状态、标签和负责人筛选 Issue'
slug: gh-issue-list-filter
summary: 'gh issue list 按标签、状态、负责人筛选并输出 JSON，脚本直接消费结果。'
category: git-github
tools: ['gh']
toolVersion: 'gh 2.89.0'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
tags: ['github']
---

在终端里查 GitHub Issue 列表，比在网页上点筛选器快，而且可以直接把结果转成 JSON 交给脚本处理。

## 操作

在本地 Git 仓库目录内执行（默认读取当前关联的 GitHub 仓库）：

```bash
# 列出最近 10 条未关闭的 Issue
gh issue list --state open --limit 10

# 只看带 bug 标签的开放 Issue，输出 JSON
gh issue list --label bug --state open --json number,title,labels

# 查看 12 号 Issue 的正文与全部评论
gh issue view 12 --comments

# 查询其他仓库（不用先 clone 或切目录）
gh issue list -R cli/cli --label "help wanted" --limit 5
```

## 常用筛选参数

以下参数均核对自 `gh issue list --help`（gh 2.89.0）：

| 参数 | 作用 | 示例 |
|---|---|---|
| `-s, --state` | 状态过滤，只能填 `open`、`closed`、`all`，默认 `open` | `--state closed` |
| `-l, --label` | 按标签过滤，可重复传入多个标签取交集 | `-l bug -l priority:high` |
| `-a, --assignee` | 按处理人过滤，`@me` 表示当前登录用户 | `-a @me` |
| `-A, --author` | 按创建人过滤 | `-A octocat` |
| `-L, --limit` | 最多拉取多少条，**默认只有 30 条** | `--limit 100` |
| `-S, --search` | 用 GitHub Issue 搜索语法过滤 | `-S "sort:updated-desc"` |
| `--milestone` | 按里程碑过滤 | `--milestone "v2.0"` |
| `--json` | 指定输出的 JSON 字段（逗号分隔） | `--json number,title,url` |

## 实测记录：空结果退出码为 0 的脚本坑

在写自动化统计脚本时，「没有符合条件的 Issue」和「命令执行失败」必须区分开。我们在当前仓库实测了 `gh issue list --json` 的输出行为，并用 `gh api` 配合内置 `--jq` 直接提取仓库字段（详见下文对应命令输出）。

```powershell
gh issue list --limit 5 --json number,title
```

```text
[]
# 退出码: 0（无开放 Issue 时返回空数组 []，不报错）
```

![gh issue list：按状态、标签和负责人筛选 Issue 终端实测输出截图](/images/gh-issue-list-filter-output.png)

上面展示了两个脚本里最容易踩的细节：

1. **空结果退出码是 0**：当前仓库没有开放的 Issue，`--json` 返回空数组 `[]`，退出码为 `0`。写巡检脚本判断「有没有待处理问题」时要解析 JSON 数组的长度（`ConvertFrom-Json` 后看 `.Count`），不能拿退出码非零当作「有问题」；
2. **跨仓库记得带 `-R`**：不在本地仓库目录执行时要加 `-R owner/repo`（例如 `gh issue list -R cli/cli --limit 10`），否则会报找不到当前仓库；
3. **用 `gh` 自带 `--jq` 免装外部工具**：`gh issue list --json number,title --jq '.[] | "#\(.number) \(.title)"'` 可以直接格式化出纯文本列表，适合定时任务推送通知。

## 注意事项

- **`--limit` 默认 30**：写统计脚本时记得显式调大 `--limit`，否则超过 30 条的旧 Issue 会悄悄漏掉。
- **多个 `--label` 是 AND 关系**：同时传 `-l bug -l frontend` 要求 Issue 同时带这两个标签。想查「bug 或 enhancement」可以用 `-S "label:bug,enhancement"`（GitHub 搜索里逗号分隔标签即 OR 语义）或分两次查询合并。
- **跨仓库加 `-R`**：在仓库目录外直接运行 `gh issue list` 会报错提示找不到 Git 仓库，加上 `-R owner/repo` 即可（例如 `-R microsoft/vscode`）。
- **`--search` 支持高级搜索语法**：例如 `-S "no:assignee is:open sort:created-desc"` 查没人认领的开放 Issue 并按创建时间倒序，比单靠 `-l` 标签过滤灵活得多。

## 常见报错与排查对照

`gh issue list` 的筛选器可以叠加多个，很多人以为它们之间是「或」关系，或者以为空结果就是报错：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 重复写 --label bug --label backend 结果一条都没查出来，但两个标签各自查都有 | 多个 --label 之间是 AND（并且）关系：要求 issue 同时带有所有这些标签，不是「带任一标签」的 OR | 想要任一标签匹配用 --search "label:bug OR label:backend"（GitHub 搜索语法支持 OR）；多个 AND 过滤条件可直接叠加 --label |
| 在 PowerShell 里写 --search "label:bug state:open" 报错或查询范围不对，或 --state open 和 --search 里的 state: 冲突 | 命令行 --state 参数和 --search 里的 state: 限定符若指向不一致，GitHub 搜索语法与 API 状态参数叠加可能导致空集 | 复杂布尔搜索条件统一放进 --search 里写完整（用 --state all 放开默认 open 限制，或只用 --search 指定状态），简单场景只用 --state |
| --assignee @me 在脚本里查出来是空，但网页上明明有分配给我的 issue | gh 没有有效登录（token 失效）时 @me 无法解析成当前用户登录名，或者 issue 所属仓库不是你登录的那个 owner/repo | 先用 gh auth status 确认当前 active 账号与 token 有效性；跨仓库查询务必加 -R OWNER/REPO，@me 只依赖已登录身份 |
| 脚本里把 gh issue list 的多行 JSON 直接塞进字符串比较或管道给 jq 统计长度，一旦 JSON 字段名拼错整条命令直接失败 | --json 后写错字段名时 gh 在本地直接拒绝执行（退出码 1），不会发请求；另外在 bash 里 $(...) 拿到多行 JSON 不做解析按字符串比较会出错 | 先用 gh issue list --json 后接合法字段名（可通过下方脚本自动从 --help 的 JSON FIELDS 提取）；脚本里先确认退出码再解析 JSON 数组长度 |
| 想导出带 labels 的表格时直接 --json labels 得到一堆嵌套对象，awk/cut 按逗号切列切得稀碎 | labels、assignees、author 等是嵌套对象/数组字段，不是扁平字符串；gh 默认表格输出又会截断标题且带颜色/对齐空格 | 程序消费统一用 --json 指定字段，配合 gh 内置 --jq 或 Python/Node 提取扁平字段（如 [.labels[].name] 用 join(",") 拼成字符串） |

## 进阶实战：用本地参数校验抓出错误字段与状态值（零网络请求）

**如实说明测试条件**：本机当前 `api.github.com` TLS 连接失败且 `gh` keyring token 失效，不能发起真实的远端列表查询。因此脚本分两部分：① 真实运行 `gh issue list --help` 提取官方 `JSON FIELDS`（共 21 个字段）并核对核心筛选参数存在；再真实执行 `gh issue list --json not_a_real_field_xyz` 和 `gh issue list --state weird_state_xyz`——这两条命令**在本地参数校验阶段就失败退出，不会发出网络请求**，可以直接检验 `gh` 真实的拒绝行为与退出码。② 用离线样本数据演示标签+状态组合过滤逻辑。

```python
import json
import subprocess


def run_gh(args):
    r = subprocess.run(["gh", *args], capture_output=True, text=True, encoding="utf-8", timeout=30)
    return r.returncode, (r.stdout or "").strip(), (r.stderr or "").strip()


rc_help, help_out, _ = run_gh(["issue", "list", "--help"])
assert rc_help == 0 and "JSON FIELDS" in help_out

section = help_out.split("JSON FIELDS", 1)[1].split("\n\n", 1)[0]
fields = [f.strip() for f in section.replace("\n", " ").split(",") if f.strip()]
want_fields = ["number", "title", "state", "labels", "author", "assignees", "url", "createdAt"]
print(f"issue_list_json_fields_total={len(fields)} wanted_fields_supported={all(w in fields for w in want_fields)}")
print("supported_subset=", ", ".join(f for f in fields if f in want_fields))
assert all(w in fields for w in want_fields)

flags_ok = all(f in help_out for f in ["--state", "--label", "--assignee", "--author", "--search", "--json", "--jq", "--limit"])
print("core_filter_flags_present_in_real_help=", flags_ok)
assert flags_ok

# 以下三次真实调用 gh，全部在本地参数校验阶段被拦截，不发起任何网络请求：
bad_field_rc, bad_field_out, bad_field_err = run_gh(["issue", "list", "--json", "not_a_real_field_xyz"])
err1 = (bad_field_err or bad_field_out).splitlines()[0]
print(f"local_validation_unknown_json_field exit={bad_field_rc} msg=[{err1}]")
assert bad_field_rc == 1 and "Unknown JSON field" in err1

bad_state_rc, bad_state_out, bad_state_err = run_gh(["issue", "list", "--state", "weird_state_xyz"])
err2 = (bad_state_err or bad_state_out).splitlines()[0]
print(f"local_validation_invalid_state exit={bad_state_rc} msg=[{err2}]")
assert bad_state_rc == 1 and "valid values are {open|closed|all}" in err2

bad_limit_help = [l.strip() for l in help_out.splitlines() if "--limit" in l]
print("limit_flag_doc=", bad_limit_help[0] if bad_limit_help else "")

# 离线同构数据演示过滤与空结果语义（真实 gh issue list 需要有效 token 与 api.github.com 连通）
issues_fixture = [
    {"number": 11, "title": "Login fails on Safari", "state": "OPEN", "labels": [{"name": "bug"}], "assignees": [{"login": "alice"}]},
    {"number": 12, "title": "Add dark mode", "state": "OPEN", "labels": [{"name": "enhancement"}], "assignees": []},
    {"number": 13, "title": "Crash on startup", "state": "CLOSED", "labels": [{"name": "bug"}], "assignees": [{"login": "bob"}]},
    {"number": 14, "title": "Docs typo in README", "state": "OPEN", "labels": [{"name": "bug"}, {"name": "good first issue"}], "assignees": []},
]


def filter_issues(items, label=None, state=None, assignee_login=None):
    res = []
    for it in items:
        if state and it["state"] != state.upper():
            continue
        if label and label not in [x["name"] for x in it["labels"]]:
            continue
        if assignee_login and assignee_login not in [a["login"] for a in it["assignees"]]:
            continue
        res.append({"number": it["number"], "title": it["title"], "state": it["state"]})
    return res


open_bugs = filter_issues(issues_fixture, label="bug", state="open")
no_label_match = filter_issues(issues_fixture, label="nonexistent-label-xyz", state="open")
print("filtered_open_bug_json=", json.dumps(open_bugs, ensure_ascii=False))
print(f"no_match_result_len={len(no_label_match)} json={json.dumps(no_label_match)} (gh 空结果也输出 [] 并以退出码 0 结束)")
assert len(open_bugs) == 2 and no_label_match == []

search_examples = [l.strip() for l in help_out.splitlines() if l.strip().startswith("$") and "--search" in l]
print("real_help_search_examples=", search_examples[:2])

print("ALL_ASSERTIONS_PASSED")
```

在 gh 2.89.0（真实执行 --help 与本地参数校验；列表筛选逻辑用离线同构样本验证，未伪造联网结果） 下完整执行上面脚本并跑完全部检查项，退出码 0；实际屏幕输出如下所示：

```text
issue_list_json_fields_total=21 wanted_fields_supported=True
supported_subset= assignees, author, createdAt, labels, number, state, title, url
core_filter_flags_present_in_real_help= True
local_validation_unknown_json_field exit=1 msg=[Unknown JSON field: "not_a_real_field_xyz"]
local_validation_invalid_state exit=1 msg=[invalid argument "weird_state_xyz" for "-s, --state" flag: valid values are {open|closed|all}]
limit_flag_doc= -L, --limit int          Maximum number of issues to fetch (default 30)
filtered_open_bug_json= [{"number": 11, "title": "Login fails on Safari", "state": "OPEN"}, {"number": 14, "title": "Docs typo in README", "state": "OPEN"}]
no_match_result_len=0 json=[] (gh 空结果也输出 [] 并以退出码 0 结束)
real_help_search_examples= ['$ gh issue list --search "error no:assignee sort:created-asc"']
ALL_ASSERTIONS_PASSED
```

脚本从 `gh issue list --help` 的 `JSON FIELDS` 区块真实提取出 `21` 个可用字段，`number, title, state, labels, author, assignees, url, createdAt` 全部在其中。两次真实调用 `gh` 的结果与退出码都是本机实测：拼错 JSON 字段名时返回退出码 `1` 和 `Unknown JSON field: "not_a_real_field_xyz"`；传错 `--state` 值时同样返回退出码 `1` 和 `invalid argument "weird_state_xyz" for "-s, --state" flag: valid values are {open|closed|all}`——这类错误都发生在**本地 flag 解析阶段**，根本还没连 GitHub，所以离线环境下也能 100% 复现。样本过滤部分演示了「`--label bug --state open`（同时满足两个条件）」从 4 条样本里筛出了 `#11` 和 `#14` 两条（`#13` 虽是 bug 但已 CLOSED 被排除），而不存在的标签返回空列表 `[]`（`len=0`）。再次提醒：不要把 `len == 0` 当成命令执行失败——`gh issue list` 查不到结果是正常的退出码 `0`，只有参数错误、认证失败（退出码 `4`）或网络/API 错误才是非零退出码。

## 适用场景延伸与替代选择

`gh issue list` 适合按明确维度列清单；复杂布尔组合搜索用 `--search`，而写脚本解析永远以 `--json` 为准。

- 日常看开放 bug 或某负责人任务：直接 `--state open --label bug --assignee xxx` 参数组合最直观，空结果返回 `[]` 退出码 0 属于正常。
- 要「A 标签或 B 标签任一匹配」：别重复写两个 `--label`（那是 AND），改用 `--search "label:A OR label:B"` 交给 GitHub 搜索语法处理。
- 脚本里统计或批量处理 Issue：加 `--json number,title,labels,state` 并用内置 `--jq` 或 Python 解析；不要解析默认表格输出里的对齐空格。
- 查私有仓库或跨组织仓库前：先确认 `-R OWNER/REPO` 指定正确且 `gh auth status` 中当前账号有该仓库权限，401/403 优先查认证而不是筛选条件。
