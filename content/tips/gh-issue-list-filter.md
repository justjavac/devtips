---
title: 'gh issue list：按状态、标签和负责人筛选 Issue'
slug: gh-issue-list-filter
summary: 'gh issue list 按标签、状态、负责人筛选并输出 JSON，脚本直接消费结果。'
category: git-github
tools: ['gh']
toolVersion: 'gh 2.89.0'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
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

## 本机实测结果与 JSON 处理

本机在一个当前没有开放 Issue 的仓库（`justjavac/devtips`）里执行：

```bash
gh issue list --limit 5 --json number,title
echo "exit=$?"
```

实际输出与退出码为：

```text
[]
exit=0
```

这揭示了一个写脚本时非常重要的行为：**筛选不到 Issue 时，`--json` 输出空数组 `[]`，退出码依然是 `0`**。如果你写定时巡检脚本判断「有没有待处理 bug」，不能只看命令成功没报错，必须判断数组长度。

加 `--jq` 可以直接把 JSON 格式化好（`gh` 内置 `--jq`，不用装 jq）：

```bash
# 打印每行 "#编号 标题"，没有结果时什么都不输出
gh issue list --state open --limit 20 --json number,title \
  --jq '.[] | "#\(.number) \(.title)"'
```

也可以导出到文件后用 PowerShell 解析（Windows 无 jq 环境适用）：

```powershell
gh issue list --state all --limit 50 --json number,title,state | ConvertFrom-Json |
  Where-Object { $_.state -eq 'OPEN' } |
  ForEach-Object { "Issue #$($_.number): $($_.title)" }
```

`--json` 支持的字段包括 `number`、`title`、`state`、`labels`、`assignees`、`author`、`body`、`comments`、`url`、`createdAt`、`updatedAt` 等，具体完整列表随时可用 `gh issue list --help` 在末尾的 JSON Fields 一节查到。

## 注意事项

- **`--limit` 默认 30**：写统计脚本时记得显式调大 `--limit`，否则超过 30 条的旧 Issue 会悄悄漏掉。
- **多个 `--label` 是 AND 关系**：同时传 `-l bug -l frontend` 要求 Issue 同时带这两个标签。想查「bug 或 enhancement」可以用 `-S "label:bug,enhancement"`（GitHub 搜索里逗号分隔标签即 OR 语义）或分两次查询合并。
- **跨仓库加 `-R`**：在仓库目录外直接运行 `gh issue list` 会报错提示找不到 Git 仓库，加上 `-R owner/repo` 即可（例如 `-R microsoft/vscode`）。
- **`--search` 支持高级搜索语法**：例如 `-S "no:assignee is:open sort:created-desc"` 查没人认领的开放 Issue 并按创建时间倒序，比单靠 `-l` 标签过滤灵活得多。
