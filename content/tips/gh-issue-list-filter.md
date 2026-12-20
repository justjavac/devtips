---
title: 'gh issue list：按状态、标签和负责人筛选 Issue'
slug: gh-issue-list-filter
summary: 'gh issue list 按标签、状态、负责人筛选并输出 JSON，终端直接查 Issue。'
category: git-github
tools: ['gh']
toolVersion: 'gh 2.89.0'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['gh', 'GitHub', 'Issue', 'CLI']
---

在终端里翻 GitHub Issue 列表，比在网页上点筛选器快得多，而且可以直接把结果转成 JSON 交给脚本或 AI 处理。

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

以下参数均来自 `gh issue list --help`（gh 2.89.0）：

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

## 输出 JSON 对接脚本

`--json` 支持的字段包括 `number`、`title`、`state`、`labels`、`assignees`、`author`、`body`、`comments`、`url`、`createdAt`、`updatedAt` 等。

配合 `jq` 提取「编号 + 标题」列表：

```bash
gh issue list --state open --limit 20 --json number,title \
  --jq '.[] | "#\(.number) \(.title)"'
```

或者用 Node.js 解析：

```bash
gh issue list --json number,title,labels > issues.json
node -e "for (const i of require('./issues.json')) console.log(i.number, i.title)"
```

## 注意事项

- **空结果不是报错**：筛选不到 Issue 时，`--json` 输出 `[]` 且退出码为 `0`。写脚本判断「有没有待处理 Issue」时，要解析数组长度或配合 `jq 'length'`，不要靠退出码判断。本机在一个无开放 Issue 的仓库执行 `gh issue list --limit 5 --json number,title`，实际返回就是 `[]`（退出码 0）。
- **`--limit` 默认 30**：写定时统计脚本时记得显式调大 `--limit`，否则超过 30 条的老 Issue 会悄悄漏掉。
- **多个 `--label` 是 AND 关系**：同时传 `-l bug -l frontend` 要求 Issue 同时带这两个标签；想查「bug 或 enhancement」用 `-S "label:bug label:enhancement"` 之外的 OR 语法或分两次查询合并。
- **跨仓库加 `-R`**：在仓库目录外直接运行 `gh issue list` 会报错提示找不到 Git 仓库，加上 `-R owner/repo` 即可。
