---
title: npm pkg get/set：命令行安全修改 package.json
slug: npm-pkg
summary: 用 npm pkg 读写 package.json，自动保持格式合法，支持嵌套键修改。
category: dev-basics
tools:
- nodejs
- npm
toolVersion: npm 11.20.0 (Node.js v26.13.1)
verifiedAt: '2026-12-23'
publishedAt: '2026-12-23'
tags:
- nodejs
- json
- cli
---

写脚手架、CI 脚本或 monorepo 发版脚本时经常要改 `package.json`：改版本号、加一条 script、删掉废弃字段。用 `sed` 或正则去改 JSON 极易把逗号、括号改坏；装个 `jsonfile` 又要多依赖。

其实 npm 自带的 `npm pkg` 子命令就是干这个的——纯本地文件读写、不访问 registry，输出天然是合法 JSON。这篇实测 `get`、`set`、`delete` 以及 workspace 子包下的真实行为。

## 操作与核心参数

在含 `package.json` 的目录下直接执行即可（脚本里也可先 `cd` 或用 `--prefix` 指定目录）：

```bash
npm pkg get name version
npm pkg set version="1.2.3" description="Internal CLI tool"
npm pkg set scripts.test="node --test"
npm pkg delete scripts.dev
```

| 子命令 / 选项 | 作用 | 实测细节 |
|---|---|---|
| `npm pkg get <字段...>` | 读取一个或多个字段 | 输出为合法 JSON：单字段字符串值带双引号，多字段返回对象 |
| `npm pkg set key=value ...` | 设置一个或多个字段 | 一条命令可连续传多个键值对；`scripts.test` 点号路径写入嵌套对象 |
| `npm pkg delete <字段...>` | 删除一个或多个字段 | 删不存在的字段不报错 |
| `--workspace=<包名>` / `-w` | 针对 monorepo 指定子包操作 | 实测 get 输出会包一层 `{包名: 值}` 的 JSON 对象（npm 11.20） |
| `--prefix <目录>` | 指定 package.json 所在目录 | 不想 cd 切换工作目录时用它指定目标包目录 |

## 本机实测：改版本号、增删 scripts 与 JSON 引号细节

在临时目录生成一个初始 `package.json`（含 `name`、`version`、`private` 和一条 `scripts.dev`），执行一条 `npm pkg set` 同时写入三个字段，再执行 `npm pkg delete` 删除 `scripts.dev`，查看 `npm pkg get` 的输出与最终文件内容。

下面这份完整演示脚本会自动在临时目录准备测试素材并执行上述流程（实测时执行的命令：`bash demo.sh`），你可以直接复制保存后运行复现：

```bash
set -euo pipefail
exec 2>&1
export NPM_CONFIG_UPDATE_NOTIFIER=false
export NPM_CONFIG_FUND=false
export NPM_CONFIG_AUDIT=false

WORK=$(mktemp -d)
trap 'cd /; rm -rf "$WORK"' EXIT
cd "$WORK"

printf '{\n  "name": "demo-app",\n  "version": "0.1.0",\n  "private": true,\n  "scripts": {\n    "dev": "vite"\n  }\n}\n' > package.json

echo "npm_version=$(npm --version)"
npm pkg set version="1.2.3" description="Internal CLI tool" scripts.test="node --test"
npm pkg delete scripts.dev

echo "== npm pkg get 输出（JSON 字符串带引号） =="
npm pkg get name version description

echo "== 最终 package.json =="
cat package.json
```

在干净临时目录中执行 `bash demo.sh` 的真实输出如下（本次执行退出码为 0）：

```text
npm_version=11.20.0
== npm pkg get 输出（JSON 字符串带引号） ==
{
  "name": "demo-app",
  "version": "1.2.3",
  "description": "Internal CLI tool"
}
== 最终 package.json ==
{
  "name": "demo-app",
  "version": "1.2.3",
  "private": true,
  "scripts": {
    "test": "node --test"
  },
  "description": "Internal CLI tool"
}
```

![npm pkg get/set：命令行安全修改 package.json 终端实测输出截图](/images/npm-pkg-output.png)

输出确认 `npm_version=11.20.0`：一条 `set` 命令把版本改成了 `1.2.3`、新增了 `description` 和 `scripts.test`，`delete` 干净删掉了 `scripts.dev` 而保留了 `test` 和 `private`。注意 `npm pkg get name version description` 多键时返回的是带缩进的 JSON 对象；单取一个字符串字段时返回的是带双引号的 JSON 字符串（如 `"1.2.3"`）。

## 常见报错与排查对照

`npm pkg` 不碰网络，问题几乎都在输出格式理解和 shell 调用方式上：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 在 bash 里写 `[ "$(npm pkg get version)" = "1.2.3" ]` 永远判断不相等 | 单字段字符串 get 输出带 JSON 双引号（值为 `"1.2.3"`），直接和裸字符串比多了一层引号 | 把右侧期望值也写成 `"\"1.2.3\""`，或用 Python `json.loads` / Node `JSON.parse` 解析后再比较 |
| 在 monorepo 里 `npm pkg get version -w ui` 拿到的不是简单字符串而是 JSON 对象 | 本机 npm 11.20 实测 `--workspace=ui` 时 get 返回 `{ "ui": "1.1.0" }`（按 workspace 包名作为键的对象，兼容多 workspace 查询） | 解析 JSON 后取对应包名键（如 Python `o['ui']` 或 jq 的 `.ui`），不要直接当纯字符串用 |
| 想设置带冒号的脚本名（如 `build:web`）被错误拆键或覆盖已有 scripts | `npm pkg set` 的路径分隔符是英文句点 `.`（`scripts.build:web` 表示 scripts 下的 `build:web` 键），另外一次写错 key 层级可能把原有 scripts 对象覆盖成字符串 | 形如 `scripts.build:web=vite build` 传参（等号右边是值，左边第一个等号前为完整路径），不确定时改前用 `npm pkg get scripts` 查看现状 |
| Python subprocess 调 `npm pkg` 报 `FileNotFoundError`（WinError 2） | Windows 上 npm 是 `npm.cmd` 批处理文件，不是 `.exe`，Python `subprocess.run(['npm', ...])` 默认不通过 shell 找不到它 | Windows Python 脚本里显式写 `['npm.cmd', 'pkg', 'get', ...]`（或 Git Bash 脚本里直接调用 `npm`） |
| 数字/布尔字段 set 后类型和预期不一致 | 不同 npm 版本对 `npm pkg set port=3000` 是否把值解析成数字/布尔类型行为不完全一致（有的版本全按字符串） | 写入后用 `npm pkg get` 看输出有没有双引号确认类型；若必须强类型控制用 `node -e` 写 JSON 更确定 |

## 进阶实战：workspace 版本隔离更新与脚本可逆修改验证

下面脚本创建一个带 `ui` 和 `api` 两个 workspace 子包的 monorepo 根目录，实测 `--workspace` 更新子包版本不影响根包、设置含冒号的脚本键、多键 JSON 解析，以及「备份 → 增删字段 → 与备份做深度相等校验」的可逆性验证。

```bash
set -euo pipefail
exec 2>&1
export NPM_CONFIG_UPDATE_NOTIFIER=false
export NPM_CONFIG_FUND=false
export NPM_CONFIG_AUDIT=false

WORK=$(mktemp -d)
trap 'cd /; rm -rf "$WORK"' EXIT
cd "$WORK"

mkdir -p packages/ui packages/api
printf '{ "name": "monorepo-root", "version": "1.0.0", "private": true, "workspaces": ["packages/*"] }\n' > package.json
printf '{ "name": "ui", "version": "1.0.0" }\n' > packages/ui/package.json
printf '{ "name": "api", "version": "1.0.0" }\n' > packages/api/package.json

echo "== 1. workspace 下 npm pkg get 返回 {包名: 值} JSON 对象 =="
npm pkg set version="1.1.0" --workspace=ui
npm pkg set version="1.1.0" --workspace=api
echo "ui_get_output=$(npm pkg get version --workspace=ui | tr -d '\n ')"
echo "root_get_output=$(npm pkg get version)"
python -c "import subprocess,json; o=json.loads(subprocess.check_output(['npm.cmd','pkg','get','version','--workspace=ui'])); assert o=={'ui':'1.1.0'}, o"
[ "$(npm pkg get version)" = '"1.0.0"' ]

echo "== 2. 嵌套脚本键（含冒号键名不加引号也能保留） =="
npm pkg set 'scripts.build:web=vite build' 'scripts.lint=eslint src'
python -c "import json; s=json.load(open('package.json'))['scripts']; print('scripts_keys=' + ','.join(sorted(s.keys()))); assert 'build:web' in s and 'lint' in s"

echo "== 3. 多键 npm pkg get 输出可直接 JSON.parse =="
python -c "import subprocess,json; d=json.loads(subprocess.check_output(['npm.cmd','pkg','get','name','version'])); print('parsed_keys=' + ','.join(sorted(d.keys()))); assert d['name']=='monorepo-root' and d['version']=='1.0.0'"

echo "== 4. 脚本化备份与可逆修改校验 =="
cp package.json package.json.bak
npm pkg set description="temp-added"
npm pkg delete description
python -c "import json; a=json.load(open('package.json')); b=json.load(open('package.json.bak')); assert a==b, (a,b); print('roundtrip_restore_semantic_equal=True')"
rm package.json.bak
echo "ALL_ASSERTIONS_PASSED"
```

上述进阶脚本同样在临时沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
== 1. workspace 下 npm pkg get 返回 {包名: 值} JSON 对象 ==
ui_get_output={"ui":"1.1.0"}
root_get_output="1.0.0"
== 2. 嵌套脚本键（含冒号键名不加引号也能保留） ==
scripts_keys=build:web,lint
== 3. 多键 npm pkg get 输出可直接 JSON.parse ==
parsed_keys=name,version
== 4. 脚本化备份与可逆修改校验 ==
roundtrip_restore_semantic_equal=True
ALL_ASSERTIONS_PASSED
```

第 1 步 `ui_get_output={"ui":"1.1.0"}` 而根包仍是 `root_get_output="1.0.0"`，子包版本精准升级未污染根包；Python 断言解析 JSON 确认结果严格等于 `{'ui': '1.1.0'}`。第 2 步 `scripts.build:web` 保留为独立键名，最终 `scripts_keys=build:web,lint`。第 3 步多键 `get` 输出被 `json.loads` 直接解析出 `name` 和 `version`。第 4 步 `description` 加了又删后，与原始备份文件深度对比 `roundtrip_restore_semantic_equal=True`。

## 注意事项与适用边界

- 字段顺序与缩进：修改后 `npm pkg` 会重新序列化 JSON（默认 2 空格缩进），原文件的字段排列顺序和缩进风格可能被规范化，提交前最好看一眼 `git diff package.json`。
- 值为空字符串：传 `key=`（等号后为空）会写入空字符串 `""` 而不是删除字段，删除字段请用 `npm pkg delete key`。
- 依赖版本范围符号：用 `npm pkg set dependencies.react='^18.3.1'` 时 bash 里 `^` 或 `~` 在单引号内最安全，避免某些 shell 扩展字符。
- 替代选择：在 Node.js 脚本内部本来就要读写 JSON 时，直接 `JSON.parse(fs.readFileSync(...))` 改完 `JSON.stringify` 少起一次子进程；在 shell 脚本里 `npm pkg` 最省事。
