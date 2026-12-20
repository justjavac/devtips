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
