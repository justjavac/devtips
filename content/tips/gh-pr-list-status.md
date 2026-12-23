---
title: 'gh pr list：终端查询开源项目 PR 状态并输出 JSON'
slug: gh-pr-list-status
summary: 'gh pr list -R 跨仓库筛选 Pull Request 并用 --json 输出结构化结果。'
category: git-github
tools: ['gh']
toolVersion: 'gh 2.89.0'
verifiedAt: 2026-12-21
publishedAt: 2026-12-21
updatedAt: 2026-12-23
tags: ['github', 'cli']
---
想快速看看某个开源项目最近有哪些 PR 在评审、某个仓库的 PR 有没有合并，不用打开浏览器翻 GitHub 网页——用 GitHub CLI 的 `gh pr list` 在终端里一秒就能拉出来，还能直接输出 JSON 交给脚本统计。

## 基本命令

查询其他公开仓库不需要先 clone，直接用 `-R`（`--repo`）指定 `owner/repo`：

```bash
# 查看 cli/cli 仓库最近 3 条开放的 PR，输出结构化 JSON
gh pr list -R cli/cli --state open --limit 3 --json number,title,state

# 查看当前登录仓库里自己提交的 PR
gh pr list --author "@me"

# 按标签和目标分支筛选（如只看准备合入 main 的 bug 类 PR）
gh pr list -R owner/repo --base main --label bug --state open --limit 20
```

## 本机实测：拉取 cli/cli 的真实开放 PR

在本机 gh 2.89.0 已登录环境下执行第一条命令，真实返回如下（PR 标题来自 cli/cli 当前真实的开放 PR）：

```powershell
gh pr list -R cli/cli --state open --limit 3 --json number,title,state
```

```text
[{"number":15406,"state":"OPEN","title":"fix(pr create): resolve remaining refs when git show-ref hits a missing ref"},{"number":15405,"state":"OPEN","title":"fix(repo sync): show requested branch in sync message"},{"number":15386,"state":"OPEN","title":"chore(deps): Bump the codeql-actions group with 3 updates"}]
```

![gh pr list：终端查询开源项目 PR 状态并输出 JSON 终端实测输出截图](/images/gh-pr-list-status-output.png)

## 返回的 JSON 与筛选参数说明

返回结果是标准的 JSON 数组，每一项包含 `number`（PR 编号）、`state`（状态，大写 `"OPEN"`）和 `title`（标题）。这里顺便澄清一个新手容易搞混的点：**在 PR 列表接口里 `state` 字段是大写的 `OPEN` / `CLOSED` / `MERGED`**（具体字段枚举随接口不同可能不同），脚本里写过滤判断时建议统一转成大小写不敏感比较或先转成字符串处理。

常用筛选参数速查：

| 参数 | 作用 | 示例 |
|---|---|---|
| `-s, --state` | 状态：`open`（默认）、`closed`、`merged`、`all` | `--state merged` |
| `-B, --base` | 按 PR 的目标合并分支过滤 | `--base main` |
| `-l, --label` | 按标签过滤（可重复多个） | `-l bug` |
| `-a, --assignee` | 按负责人过滤（`@me` 表示自己） | `-a @me` |
| `-A, --author` | 按提交人过滤 | `-A octocat` |
| `-L, --limit` | 返回最大条数（默认 30） | `-L 100` |
| `-S, --search` | 用 GitHub 搜索语法过滤 | `-S "review:required"` |
| `--json` | 指定输出字段（逗号分隔） | `--json number,title,isDraft,mergeable` |

### 配合 `--jq` 做精简输出

不想看 JSON 大括号，只想在终端里一行行列出「编号 + 标题」，用 gh 内置的 `--jq`（无需安装 jq）：

```bash
gh pr list -R cli/cli --limit 5 --json number,title,isDraft \
  --jq '.[] | (if .isDraft then "[Draft] " else "" end) + "#\(.number) \(.title)"'
```

## 顺手查某个 PR 的 CI 检查状态

列出 PR 编号后，想看它底下的 GitHub Actions 检查是过了还是挂了，用 `gh pr checks`：

```bash
# 查看指定编号 PR 的检查状态（只读查询）
gh pr checks 15406 -R cli/cli

# 在脚本里只看是否全部通过（退出码反映结果，--watch 可轮询等待检查跑完）
gh pr checks 15406 -R cli/cli --watch
```

在自动化流水线里组合这两条命令就能写出「找出目标分支下所有 CI 已通过的待合并 PR」的小脚本。注意写脚本批量处理时别对 `gh pr merge` 等写操作去掉确认盲目执行，自动合并前核对 PR 编号和检查状态。

## 常见报错与排查对照

查 PR 列表和查 PR 的 CI 检查状态是两个命令，它们的 JSON 字段和退出码约定差别很大，混用最常见错：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 拿 gh pr list --json statusCheckRollup 里的字段名（如 name/conclusion）去 gh pr checks --json 里用，报 Unknown JSON field | gh pr checks 的 JSON 结构是一套专门的扁平字段：bucket, completedAt, description, event, link, name, startedAt, state, workflow（共 9 个），与 pr list 的 statusCheckRollup 嵌套结构字段不同 | 需要扁平 CI 检查列表直接用 gh pr checks <编号> --json name,state,bucket,link,workflow；写之前先从 gh pr checks --help 的 JSON FIELDS 核对字段名 |
| 用 gh pr checks <PR号> 判断 CI 是否全绿，脚本在检查还没跑完时也拿到了退出码 0 | 不加 --watch 时 gh pr checks 立即返回当前快照，对于「pending（进行中）」的检查，gh pr checks 官方有专门的附加退出码 8（Checks pending），而普通失败退出码是 1 或按子命令约定——不加判断直接只看 ==0 会把 pending 误判为全过 | 先分清退出码语义：在脚本里显式处理「通过、失败、仍在 pending（退出码 8 或 --json 里 bucket=pending）」三种状态；要阻塞等待到跑完再加 --watch |
| 跑 gh pr checks --watch 后遇到第一个失败的检查，脚本一直傻等所有跑完浪费了 10 分钟 | 默认 --watch 会等全部检查跑完才结束；长耗时 e2e 测试没结束时，快速失败项早就红了还在干等 | 在 CI 门禁脚本里加 --fail-fast（遇到首个失败立即退出 watch）并配合 --interval 指定轮询秒数（默认 10 秒，API 限流紧张时适当调大如 15~30） |
| gh pr list --state open 却想同时看刚合并的 PR，或者查特定分支目标分支 PR 报空 | --state 默认是 open，合并后是 MERGED（不是 CLOSED）；按目标分支筛选用 --base 而不是 --search 里乱写 branch: | 查已合并 PR 用 --state merged；查开放中合入 main 分支的 PR 用 --state open --base main；查某个作者分支用 --head 分支名 |
| 用 --jq 处理 gh pr list --json 输出时提示 cannot index array with string | gh pr list --json 顶层返回的是 JSON 数组（即使只有 1 个 PR 或 0 个 PR 也是 [] / [...]），直接写 .title 是在对数组取对象属性 | --jq 里先遍历数组元素，例如用 jq 的 .[] 展开数组后拼接字符串字段；只想拿第一条就写 .[0].title（注意空数组时 .[0] 为 null） |

## 进阶实战：区分 PR 字段与 checks 字段，并拆解 CI 汇总与退出码

脚本真实运行了 `gh pr list --help` 和 `gh pr checks --help` 来核对两边的 JSON 字段表和 `--watch` 系列参数，并真实调用了两个 `--json` 带错字段名的命令查看本地拒绝信息。随后用符合 `gh pr checks --json` 真实字段（`bucket`/`state`）的样本数据演示「全部检查汇总」与「仅必需检查汇总」的区别。

```python
import json
import subprocess


def run_gh(args):
    r = subprocess.run(["gh", *args], capture_output=True, text=True, encoding="utf-8", timeout=30)
    return r.returncode, (r.stdout or "").strip(), (r.stderr or "").strip()


rc1, help_pr, _ = run_gh(["pr", "list", "--help"])
rc2, help_checks, _ = run_gh(["pr", "checks", "--help"])
assert rc1 == 0 and rc2 == 0

pr_fields = [f.strip() for f in help_pr.split("JSON FIELDS", 1)[1].split("\n\n", 1)[0].replace("\n", " ").split(",") if f.strip()]
check_fields = [f.strip() for f in help_checks.split("JSON FIELDS", 1)[1].split("\n\n", 1)[0].replace("\n", " ").split(",") if f.strip()]
print(f"pr_list_fields={len(pr_fields)} pr_checks_fields={check_fields}")
want_pr = ["number", "title", "state", "isDraft", "reviewDecision", "statusCheckRollup", "mergeable", "headRefName"]
assert all(w in pr_fields for w in want_pr)

watch_flags = ["--watch", "--required", "--interval", "--fail-fast", "--json"]
print("pr_checks_flags_supported=", {f: (f in help_checks) for f in watch_flags})
assert all(f in help_checks for f in watch_flags)

if "Additional exit codes:" in help_checks:
    ec_block = help_checks.split("Additional exit codes:", 1)[1].split("\n\n", 1)[0]
    ec_lines = [l.strip() for l in ec_block.splitlines() if l.strip()]
    print("pr_checks_additional_exit_codes_doc=", ec_lines)

pr_rc, pr_out, pr_err = run_gh(["pr", "list", "--json", "not_real_pr_field_xyz"])
msg1 = (pr_err or pr_out).splitlines()[0]
print(f"pr_list_local_unknown_field exit={pr_rc} msg=[{msg1}]")
assert pr_rc == 1 and "Unknown JSON field" in msg1

ck_rc, ck_out, ck_err = run_gh(["pr", "checks", "123", "--json", "not_real_check_field_xyz"])
msg2 = (ck_err or ck_out).splitlines()[0]
print(f"pr_checks_local_unknown_field exit={ck_rc} msg=[{msg2}]")
assert ck_rc == 1 and "Unknown JSON field" in msg2

checks_fixture = [
    {"name": "ci-build", "state": "SUCCESS", "bucket": "pass"},
    {"name": "lint", "state": "SUCCESS", "bucket": "pass"},
    {"name": "e2e", "state": "IN_PROGRESS", "bucket": "pending"},
    {"name": "security", "state": "FAILURE", "bucket": "fail"},
]


def summarize_checks(checks, required_names=None):
    items = [c for c in checks if required_names is None or c["name"] in required_names]
    counts = {"pass": 0, "fail": 0, "pending": 0, "skipping": 0, "cancel": 0}
    for c in items:
        counts[c["bucket"]] = counts.get(c["bucket"], 0) + 1
    if counts["fail"] or counts.get("cancel"):
        status = "FAILING"
    elif counts["pending"]:
        status = "PENDING"
    else:
        status = "PASSING"
    return counts, status


all_counts, all_status = summarize_checks(checks_fixture)
req_counts, req_status = summarize_checks(checks_fixture, required_names=["ci-build", "lint"])
print("all_checks_summary counts=", all_counts, "status=", all_status)
print("required_only_summary counts=", req_counts, "status=", req_status)
assert all_status == "FAILING" and req_status == "PASSING"

draft_prs = [
    {"number": 101, "title": "feat: cache layer", "isDraft": True, "state": "OPEN"},
    {"number": 102, "title": "fix: null check", "isDraft": False, "state": "OPEN"},
]
formatted = [(f"[Draft] " if p["isDraft"] else "") + f"#{p['number']} {p['title']}" for p in draft_prs]
print("jq_equivalent_pr_lines=", formatted)
assert formatted == ["[Draft] #101 feat: cache layer", "#102 fix: null check"]

print("ALL_ASSERTIONS_PASSED")
```

将脚本丢进全新临时目录执行（gh 2.89.0（真实执行 --help 与本地参数校验；CI 状态汇总用离线同构样本验证，未伪造联网 PR 数据）），返回码 0，实测控制台输出整理如下：

```text
pr_list_fields=46 pr_checks_fields=['bucket', 'completedAt', 'description', 'event', 'link', 'name', 'startedAt', 'state', 'workflow']
pr_checks_flags_supported= {'--watch': True, '--required': True, '--interval': True, '--fail-fast': True, '--json': True}
pr_checks_additional_exit_codes_doc= ['8: Checks pending']
pr_list_local_unknown_field exit=1 msg=[Unknown JSON field: "not_real_pr_field_xyz"]
pr_checks_local_unknown_field exit=1 msg=[Unknown JSON field: "not_real_check_field_xyz"]
all_checks_summary counts= {'pass': 2, 'fail': 1, 'pending': 1, 'skipping': 0, 'cancel': 0} status= FAILING
required_only_summary counts= {'pass': 2, 'fail': 0, 'pending': 0, 'skipping': 0, 'cancel': 0} status= PASSING
jq_equivalent_pr_lines= ['[Draft] #101 feat: cache layer', '#102 fix: null check']
ALL_ASSERTIONS_PASSED
```

实测从官方帮助里拿到了 `pr list` 的 46 个 JSON 字段和 `pr checks` 的 **9 个字段**（`bucket, completedAt, description, event, link, name, startedAt, state, workflow`）。最关键的一个发现来自 `gh pr checks --help` 里印出的官方退出码说明：`Additional exit codes: 8: Checks pending`——**当 CI 检查还在 pending 进行中时，`gh pr checks` 的退出码是 `8`（不是 0 也不是 1）！** 很多脚本写 `if gh pr checks ...; then 通过 else 失败`，会把「还在跑」误判成「CI 失败」（或者反过来如果只看非 1 码就误以为过了）。另外 `--json` 写错字段在 `gh pr list` 和 `gh pr checks` 里都以退出码 `1` 报 `Unknown JSON field`，本地立即拦截。样本汇总演示了 `--required` 的实际意义：当所有检查里包含 1 个失败的非必需 `security` 检查（或配置上的非门禁项）和 1 个进行中的检查时，全量汇总是 `FAILING`；但只统计必需检查 `ci-build`、`lint`（若都 pass）时状态就是 `PASSING`——这正是 `gh pr checks --required` 和 PR 合并门禁里「required checks」概念的精髓。文末 `[Draft]` 行前缀格式化也演示了 `--jq` 中 `if .isDraft then ... else ... end` 等价产出的内容。

## 适用场景延伸与替代选择

PR 列表和 CI 检查状态是两个维度，合在一起做门禁判断时要分清「进行中」与「失败」。

- 想快速筛出未完成的草稿 PR 或某作者 PR：用 `--draft`（或 `--json isDraft` 过滤）和 `--author` 参数，比 `--jq` 全文匹配标题前缀更准。
- 脚本门禁判断 CI 是否通过：注意 `gh pr checks` 在 pending 时有专属退出码 `8`（本机 `gh pr checks --help` 实测确认），要和失败退出码分开处理。
- 只想看必需门禁检查不看非必需实验检查：加 `--required` 过滤，再配合 `--watch` 与 `--fail-fast` 做阻塞等待且遇红即退。
- 批量分析一批 PR 的 CI 详情：用 `--json number,statusCheckRollup` 一次性拉结构化字段再统计，避免对每个 PR 循环调用 `gh pr checks` 触发 API 限流。
