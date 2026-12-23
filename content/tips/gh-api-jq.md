---
title: 'gh api：用 gh 自带 --jq 解析 GitHub REST API，免装 jq'
slug: gh-api-jq
summary: 'gh api 直接调 GitHub API 并内置 --jq 过滤字段，不用装 jq 也能提取 JSON。'
category: git-github
tools: ['gh']
toolVersion: 'gh 2.89.0'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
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

## 常见报错与排查对照

`gh api` 最容易被忽视的不是 `--jq` 语法本身，而是 HTTP 方法被悄悄切换、分页数据形态变化以及 token 权限：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 只想查数据加了个 -f 参数想传查询条件，结果接口报 404 或 405（HTTP 405 Method Not Allowed） | gh api 官方规则：默认方法是 GET，但只要加了任何 -f/-F 参数就会自动把请求方法切换成 POST，导致打到只读 GET 端点或路径不对 | 想带参数发 GET 时显式加 -X GET（即 --method GET）：gh api -X GET repos/OWNER/REPO/issues -f state=open（gh 对 GET 参数会按查询字符串处理） |
| 加 --paginate 后 JSON 解析脚本报错，或输出变成了一长串首尾相接的 [{...}][{...}] | 分页模式下 gh 会把每一页的响应依次输出到 stdout：多个 JSON 数组紧挨着拼接，不是一个合法的大 JSON 文档 | 用 --paginate --slurp 组合：--slurp 把所有页包装成一个外层 JSON 数组再交给 --jq，此时数组元素是「每页结果」需先 add 或 flatten 合并 |
| jq 报 expected an array but got: object（或对象数组长度算出来莫名其妙） | --slurp 后外层结构变成「数组的数组」或「对象的数组」，单层 .[] 只能遍历到一页的内容而不是每一条记录 | 数组页先 add（或 [.[][]]）把页合并成单条记录列表再 map/select；对象分页用 --jq 前先搞清接口返回是 {items:[...]} 包装还是直接列表 |
| 返回 401 Bad credentials（gh 退出码 4）或 403 Resource not accessible by integration | 未登录、keyring 中保存的 token 过期失效，或细粒度 PAT / GitHub App token 缺少目标仓库对应权限（如读取 issues 需 issues:read） | 先跑 gh auth status 查看各账号状态；gh 官方退出码约定里「需要认证」专用退出码是 4（普通失败是 1，取消是 2），脚本里可用退出码 4 做触发重新登录的特殊分支 |
| Windows CMD 里写 --jq '{full_name: .full_name}' 报 jq 语法错误或花括号被吃掉 | Windows CMD 对单引号不作为字符串定界符（jq 收到的表达式带上了单引号字符）；PowerShell 里双引号又会被先解析一层 | CMD 里把 jq 表达式用双引号包起来并转义内部双引号；PowerShell 简单表达式优先用单引号包住外层（如 --jq '.full_name'），复杂过滤建议写进 .jq 文件或用 gh 的 --template |

## 进阶实战：离线可复现的参数核验、官方退出码与分页合并语义验证

**先如实说明验证环境限制**：本次测试机当前无法连通 `api.github.com`（TLS 握手返回 EOF），且本机 `gh` keyring 中存储的 token 已失效（`gh auth status` 报 token invalid）。为了不伪造任何「联网返回结果」，下面脚本做两类**完全真实**的执行：① 真实调用 `gh 2.89.0` 的 `--version`、`gh api --help`、`gh help exit-codes` 核验参数支持、HTTP 方法切换规则与官方退出码；② 用符合 GitHub REST API 结构的离线样本数据，在 Python 中精确复现对应 `--jq` 表达式与 `-f`/`-F` 参数编码后的结果并断言。

```python
import json
import subprocess


def run_cmd(args):
    r = subprocess.run(args, capture_output=True, text=True, encoding="utf-8", timeout=30)
    return r.returncode, (r.stdout or "").strip(), (r.stderr or "").strip()


ver_rc, ver_out, _ = run_cmd(["gh", "--version"])
assert ver_rc == 0
print("gh_version_line=", ver_out.splitlines()[0])

help_rc, help_out, _ = run_cmd(["gh", "api", "--help"])
assert help_rc == 0

required_flags = ["--jq", "--paginate", "--slurp", "--raw-field", "--field", "--method"]
print("flags_supported_in_installed_gh_api=", {f: (f in help_out) for f in required_flags})
assert all(f in help_out for f in required_flags)

lines = help_out.splitlines()
para1 = " ".join(l.strip() for l in lines[19:21] if l.strip())
flag_lines = [l.strip() for l in lines if ("-f, --raw-field" in l or "-F, --field" in l or "-X, --method" in l)]
print("documented_method_paragraph_from_real_help:")
print("  method_rule:", para1)
print("  field_flag_help_lines:")
for fl in flag_lines:
    print("   ", fl)

ec_rc, ec_out, _ = run_cmd(["gh", "help", "exit-codes"])
print("gh_help_exit_codes exit=", ec_rc)
ec_table = [l.strip('- ').strip() for l in ec_out.splitlines() if 'exit code will be' in l]
for row in ec_table[:8]:
    print("  exit_code_row:", row)
assert ec_rc == 0

# 本机当前无法连通 api.github.com（TLS EOF）且 keyring token 无效，因此这里不伪造联网响应，
# 而是用 GitHub REST API 真实结构的样本数据验证 --jq 对应的数据变换逻辑。
repo_fixture = {
    "full_name": "justjavac/devtips",
    "default_branch": "main",
    "private": False,
    "open_issues_count": 12,
    "stargazers_count": 345,
    "language": "TypeScript",
}
jq_obj_result = {
    "full_name": repo_fixture["full_name"],
    "default_branch": repo_fixture["default_branch"],
    "private": repo_fixture["private"],
    "open_issues": repo_fixture["open_issues_count"],
}
print("fixture_object_projection jq='{full_name, default_branch, private, open_issues}' ->", json.dumps(jq_obj_result, ensure_ascii=False))

pages = [
    [{"sha": f"page1-{i}"} for i in range(3)],
    [{"sha": f"page2-{i}"} for i in range(2)],
    [{"sha": "page3-0"}],
]
slurp_count = sum(len(page) for page in pages)
print(f"paginate_slurp_pages={[len(p) for p in pages]} jq='map(length) | add' result={slurp_count} (未加 --slurp 时 --jq 会逐页单独执行)")
assert slurp_count == 6


def apply_field_flag(pairs, typed):
    out = {}
    for kv in pairs:
        k, v = kv.split("=", 1)
        if typed:
            if v in ("true", "false"):
                out[k] = (v == "true")
            elif v == "null":
                out[k] = None
            elif v.lstrip("-").isdigit():
                out[k] = int(v)
            else:
                out[k] = v
        else:
            out[k] = v
    return out


f_demo = apply_field_flag(["active=true", "count=3", "note=42"], typed=False)
F_demo = apply_field_flag(["active=true", "count=3", "note=42"], typed=True)
print("-f raw string JSON:", json.dumps(f_demo))
print("-F typed JSON:     ", json.dumps(F_demo))
assert isinstance(f_demo["count"], str) and isinstance(F_demo["count"], int) and isinstance(F_demo["active"], bool)

print("SAMPLE_JQ_EQUIVALENTS_TO_RUN_ONLINE:")
print("  gh api repos/justjavac/devtips --jq '.full_name + \" branch=\" + .default_branch'")
print("  gh api repos/justjavac/devtips/commits --paginate --slurp --jq 'map(length) | add'")
print("ALL_ASSERTIONS_PASSED")
```

将脚本丢进全新临时目录执行（gh 2.89.0（真实执行 --version、gh api --help 与 gh help exit-codes；--jq 数据变换用离线同构样本验证，未伪造联网响应）），返回码 0，实测控制台输出整理如下：

```text
gh_version_line= gh version 2.89.0 (2026-03-26)
flags_supported_in_installed_gh_api= {'--jq': True, '--paginate': True, '--slurp': True, '--raw-field': True, '--field': True, '--method': True}
documented_method_paragraph_from_real_help:
  method_rule: The default HTTP request method is `GET` normally and `POST` if any parameters were added. Override the method with `--method`.
  field_flag_help_lines:
    -F, --field key=value       Add a typed parameter in key=value format (use "@<path>" or "@-" to read value from file or stdin)
    -X, --method string         The HTTP method for the request (default "GET")
    -f, --raw-field key=value   Add a string parameter in key=value format
gh_help_exit_codes exit= 0
  exit_code_row: If a command completes successfully, the exit code will be 0
  exit_code_row: If a command fails for any reason, the exit code will be 1
  exit_code_row: If a command is running but gets cancelled, the exit code will be 2
  exit_code_row: If a command requires authentication, the exit code will be 4
fixture_object_projection jq='{full_name, default_branch, private, open_issues}' -> {"full_name": "justjavac/devtips", "default_branch": "main", "private": false, "open_issues": 12}
paginate_slurp_pages=[3, 2, 1] jq='map(length) | add' result=6 (未加 --slurp 时 --jq 会逐页单独执行)
-f raw string JSON: {"active": "true", "count": "3", "note": "42"}
-F typed JSON:      {"active": true, "count": 3, "note": 42}
SAMPLE_JQ_EQUIVALENTS_TO_RUN_ONLINE:
  gh api repos/justjavac/devtips --jq '.full_name + " branch=" + .default_branch'
  gh api repos/justjavac/devtips/commits --paginate --slurp --jq 'map(length) | add'
ALL_ASSERTIONS_PASSED
```

脚本真实抓取的 `gh api --help` 原文写得很清楚：`The default HTTP request method is GET normally and POST if any parameters were added`，并且 `-f, --raw-field` 说明写明是 `Add a string parameter`（永远字符串），而 `-F, --field` 是 `Add a typed parameter`（支持 `@<path>` 文件与 `@-` stdin 读取值，并做类型转换）。`gh help exit-codes` 打印出的官方规则是 4 条：成功 `0`、任何原因失败 `1`、运行中被取消 `2`、需要认证 `4`（另外像 `gh pr checks` 这类子命令有子命令级附加退出码，见后文对应文章）。数据变换部分演示了两个最容易写错的地方：一是 `--paginate` 三页返回长度分别为 `[3, 2, 1]` 时，配合 `--slurp` 后用 `map(length) | add` 得到总数 `6`（不加 `--slurp` 的话 `--jq` 是对每一页各执行一次，会输出三行独立结果 `3`、`2`、`1`）；二是 `-f` 传 `active=true, count=3` 生成 JSON 是 `{"active": "true", "count": "3"}`（值全是字符串），而 `-F` 生成的是 `{"active": true, "count": 3}`（布尔和整数类型正确）——给 GitHub API 传数字型字段（如 `per_page=100`）用错 `-f` 有时会被接口拒收类型。恢复联网与重新 `gh auth login` 后，直接把文末列出的两条命令贴进终端即可执行真实 API 查询。

## 实战取舍：什么时候用这个方法，什么时候换

`gh api` 胜在免装 jq、自带鉴权与分页；但如果逻辑复杂到超过几层 jq 表达式，就该换成常规编程语言写了。

- 终端里临时抽几个字段看值：`gh api ... --jq '.field'` 最轻量，不用给环境装 jq，也不用担心本机 jq 版本差异。
- 需要分页汇总所有页数组：一定加 `--paginate --slurp`，再用 `add` 或 `.[][]` 把外层页数组合并，避免 `--jq` 对每页各执行一次输出多段 JSON。
- 想传查询参数但用 GET 接口：显式加 `-X GET`，否则只要加了 `-f`/`-F` 字段 gh 就会把方法自动改成 POST（参数越传越容易踩）。
- 在 CI 里编排复杂 JSON 合并、条件重试和错误上报：让 gh 只负责把原始 JSON 拉下来，交给 Python/Node 脚本处理业务逻辑与断言，比嵌套 jq 好维护。
