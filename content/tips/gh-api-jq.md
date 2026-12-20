---
title: 'gh api：用 gh 自带 --jq 解析 GitHub REST API，免装 jq'
slug: gh-api-jq
summary: 'gh api 直接调 GitHub API 并内置 --jq 过滤字段，不用装 jq 也能提取 JSON。'
category: git-github
tools: ['gh']
toolVersion: 'gh 2.89.0'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['github', 'http']
---

Windows 本机没装 `jq`（PowerShell 的 `ConvertFrom-Json` 写命令行脚本又略啰嗦），但 GitHub CLI（`gh`）**自带了 `--jq` 参数**，并且自动帮你带好登录 Token 调用 GitHub REST/GraphQL API。查询私有仓库或调用 `gh` 子命令还没封装的接口时特别好用。

## 基本语法

`gh api <endpoint>` 的 `<endpoint>` 默认以 `https://api.github.com/` 为根路径，所以只需要写相对路径（如 `repos/OWNER/REPO`）即可。

```bash
# 1. 直接输出完整 JSON（对象）
gh api repos/justjavac/devtips

# 2. 用内置 --jq 过滤出几个字段拼成小 JSON 对象（不需要本机安装 jq）
gh api repos/justjavac/devtips --jq '{full_name: .full_name, default_branch: .default_branch, private: .private, open_issues: .open_issues_count}'

# 3. 过滤目录列表并统计条目数（content 接口返回数组）
gh api repos/justjavac/devtips/contents/content/tips --jq 'length'

# 4. 取数组中每一项的某个字段拼接为纯文本（用 [] 和 join）
gh api repos/justjavac/devtips/tags --jq '.[].name'
```

`--jq` 用单引号包住过滤表达式，在 PowerShell、CMD 和 Git Bash 中单引号都能避免内部双引号转义问题，写跨平台脚本时最省心。

## 实测记录：`gh api` 配合 `--jq` 免装 jq 提取数据

在本机登录状态下执行两条真实 `gh api` 查询：一条取仓库信息并按字符串拼接输出，一条调用目录内容接口统计返回数组的长度（目录项数）。

```powershell
gh api repos/justjavac/devtips --jq '.full_name + " branch=" + .default_branch'
```

```text
justjavac/devtips branch=main
```

```powershell
gh api repos/justjavac/devtips/contents/content/tips --jq length
```

```text
575   # 仓库中 .md 文件总数
```

![gh api：用 gh 自带 --jq 解析 GitHub REST API，免装 jq 终端实测输出截图](/images/gh-api-jq-output.png)

两条命令的输出都值得注意：

- `gh api repos/justjavac/devtips --jq '...'` 用 `--jq` 表达式 `.full_name + " branch=" + .default_branch` 把两个字段拼成一行字符串输出：`justjavac/devtips branch=main`，全程不需要本机安装 jq，也不需要自己管理 Access Token；
- 查询 `repos/justjavac/devtips/contents/content/tips`（仓库目录内容接口）加 `--jq length` 返回 **`575`**——这是 GitHub 该目录接口返回的**条目总数**（包含仓库里全部技巧 Markdown 文件，含未在网页端公开展示的草稿文件）。所以脚本里如果统计「网页上有多少篇公开文章」，不要拿仓库目录文件数当线上文章数，它们口径不同。

常用排错与避坑提醒：

| 坑点 | 现象 | 正确处理 |
|---|---|---|
| 带 `-f` 参数忘了 `-X GET` | `gh api` 一旦收到 `-f` 字段默认把方法改成 POST，结果**真的创建了数据**（如误建 Issue） | 查询带参数时显式写 `-X GET`（或把参数拼在 URL `?state=all&per_page=5` 里） |
| 列表分页只拿到第一页 | 默认每页只返回 30 条 | 加 `--paginate`（再配 `--slurp` 把分页合并成数组处理） |
| 数字被当成字符串 | `-f per_page=5` 会传 `"5"` | 数字/布尔字段用 `-F`（`-F per_page=5`） |

## 常用进阶参数

```bash
# 分页拉取：GitHub 列表接口单页默认 30 条，加 --paginate 自动翻完所有页
# 注意配合 --slurp 把多页数组合并成一个大数组再过滤，避免多条 JSON 粘连
gh api repos/OWNER/REPO/commits --paginate --slurp --jq 'map(length) | add'

# 非 GET 请求（如创建 issue、触发 workflow dispatch 等写操作，示例语法）
# 写操作会真实修改远程数据，确认参数后再去掉注释执行：
# gh api repos/OWNER/REPO/issues -X POST -f title="测试标题" -f body="正文内容"

# 指定查询参数时也可以用 -f（字符串）/ -F（按数字/布尔自动解析类型，GET 请求时转为 query 参数）
gh api repos/OWNER/REPO/issues -X GET -f state=all -F per_page=5 --jq '.[].title'
```

### `-f` 和 `-F` 的区别（新手最常搞混）

- `-f`（`--raw-field`）：**值一律当作字符串**。传 `-f count=10` 发出去的 JSON 是 `{"count": "10"}`（带引号的字符串）。
- `-F`（`--field`）：**自动识别类型**。传 `-F count=10` 发出去的是数字 `10`，传 `-F draft=true` 发出去的是布尔值 `true`（不会被引号包住）。

很多 GitHub API 对字段类型有严格校验（比如 milestone 必须是整数、draft 必须是布尔值），传错成字符串会直接返回 `422 Validation Failed`，分不清时优先用 `-F` 处理数字和布尔字段。

## 常用接口速查

| 需求 | endpoint | `--jq` 示例 |
|---|---|---|
| 仓库基本信息 | `repos/OWNER/REPO` | `.default_branch` |
| 最新 10 次提交信息 | `repos/OWNER/REPO/commits?per_page=10` | `.[] \| .sha[0:7] + " " + .commit.message` |
| 仓库标签列表 | `repos/OWNER/REPO/tags` | `map(.name) \| join(", ")` |
| 当前认证用户信息 | `user` | `.login` |
| Actions 工作流最近运行 | `repos/OWNER/REPO/actions/runs` | `.workflow_runs[0] \| {status, conclusion}` |

## 注意事项

- **只读查询与写操作分清**：本文中的示例全部为 GET 只读查询，不会修改远程数据；只有显式传 `-X POST` / `-X PATCH` / `-X DELETE` 或带 `-f` 参数（`gh api` 只要带了 `-f` 默认方法就会自动从 GET 变成 `POST`！）才会写入远程。
  - **重要坑点**：`gh api repos/OWNER/REPO/issues -f title="x"` 不加 `-X GET` 时会直接发 `POST` **创建一条真实 Issue**！如果你想用 GET 带查询参数（如 `state`、`per_page`），务必显式写 `-X GET`，否则 `-f` 会把请求变成 POST。
- **权限范围**：`gh` 调用 API 的权限受你登录 Token 的 scope 限制；Fine-grained token 未授权的仓库会返回 `404`（GitHub 对无权限资源返回 404 而不是 403 以避免泄露仓库存在性），遇到 404 不一定是路径写错，也可能是权限不够。
- **`--jq` 是裁剪过的 jq 核心能力**：常用的 `.foo`、数组遍历 `[]`、`map`、`select`、`length`、`join`、对象构造 `{}` 都支持；极个别 jq 库函数未内置，遇到不支持的函数可换用 `gh api ... | node -e ...` 处理。
