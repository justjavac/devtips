---
title: 'gh pr list：终端查询开源项目 PR 状态并输出 JSON'
slug: gh-pr-list-status
summary: 'gh pr list -R 跨仓库筛选 Pull Request 并用 --json 输出结构化结果。'
category: git-github
tools: ['gh']
toolVersion: 'gh 2.89.0'
verifiedAt: 2026-12-21
publishedAt: 2026-12-21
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
