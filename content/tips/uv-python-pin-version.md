---
title: 'uv python pin：把项目 Python 版本写进 .python-version 统一团队环境'
slug: uv-python-pin-version
summary: 'uv python pin 3.13 生成版本锁定文件，之后 uv run 自动选用对应 Python 运行。'
category: dev-basics
tools: ['uv', 'python']
toolVersion: 'uv 0.12.5'
verifiedAt: 2026-12-22
publishedAt: 2026-12-22
tags: ['uv', 'python', 'dev-env']
---
团队一起做 Python 项目时最头疼的事之一是「我电脑上跑得好好的」——小明装的是 Python 3.11、小红用的是 3.13，装依赖时有的包在 3.13 上还没有预编译轮子，行为细节也不一致。统一团队本机 Python 版本最简单的方法就是用 `uv python pin` 在项目目录里放一个 `.python-version` 文件。

## 基本命令

在项目的根目录下执行：

```bash
# 把当前项目固定使用 Python 3.13（可以写 3.13 或精确到补丁版 3.13.3）
uv python pin 3.13
```

执行后当前目录会生成（或更新）一个 `.python-version` 文件。之后只要你在这个目录（或其子目录）里运行 `uv run python ...` 或 `uv run <脚本>`，`uv` 就会自动读取这个文件，选用符合该版本的 Python 解释器来执行——**不需要先手动 `activate` 虚拟环境，也不会误用 PATH 里碰巧排在前面的其他 Python 版本**。

## 本机实测：生成文件内容并验证运行版本

我们在一个空的项目目录里执行 `uv python pin 3.13`，读取生成的 `.python-version` 文件内容，随后在该目录执行 `uv run python --version` 查看实际运行的 Python 版本号。

```powershell
uv python pin 3.13
```

```text
Pinned `.python-version` to `3.13`
.python-version 文件内容: 3.13
```

```powershell
uv run python --version
```

```text
Python 3.13.3
```

![uv python pin：把项目 Python 版本写进 .python-version 统一团队环境 终端实测输出截图](/images/uv-python-pin-version-output.png)

## 结果解读：文件很小，作用很实在

实测输出里三个关键点一目了然：

1. `uv python pin 3.13` 返回提示 `Pinned \`.python-version\` to \`3.13\``（把版本钉住到了 3.13）；
2. 生成的 `.python-version` 文件内容只有一行文本：**`3.13`**（干净简单，没有任何花哨配置格式）；
3. 接着直接运行 `uv run python --version`（注意我们没有手动激活任何 venv），输出的是 **`Python 3.13.3`**——uv 自动选用了它管理的 CPython 3.13.3（与项目锁定的大版本 3.13 一致；如果本机 uv 缓存里还没有符合要求的解释器，`uv run` 在首次运行时会自动下载好对应版本的受管理 Python 再用它运行）。

## `.python-version` 和 `pyproject.toml` 的 `requires-python` 有什么区别？

这两个都能约束 Python 版本，但职责不同，新手常搞混：

| 配置位置 | 写法示例 | 表达的含义 | 提交进 Git 建议 |
|---|---|---|---|
| `.python-version` 文件（由 `uv python pin` 生成） | `3.13` 或 `3.13.3` | **指定本机/团队开发具体用哪个解释器版本**（精确到次版本或补丁版本） | 建议提交，团队统一开发版本 |
| `pyproject.toml` 里的 `requires-python` | `">=3.10"` 或 `">=3.11,<4"` | **声明项目代码兼容的版本范围**（给依赖解析和分发打包看） | 必须提交（标准项目元数据） |

例如你团队统一用 3.13 开发（`.python-version` 写 `3.13`），但你的开源库代码兼容 3.11 到 3.13（`pyproject.toml` 写 `requires-python = ">=3.11"`），两者可以同时存在互不冲突：`uv` 在本地开发时优先按 `.python-version` 挑解释器，解析依赖时又遵守 `requires-python` 的兼容范围规则。

## 进阶实用选项

- **写完整解析后的路径（`--resolved`）**：执行 `uv python pin 3.13 --resolved` 时，`.python-version` 里写的不是版本号 `'3.13'`，而是 uv 找到的那个解释器的**绝对路径**。适合本机有多个自定义安装路径 Python 时精确锁死解释器二进制位置（但这种含个人机器绝对路径的写法**不适合提交到团队共享仓库**，团队共享推荐写版本号 `3.13`）。
- **全局默认版本**：`uv python pin --global 3.13`（在 uv 的全局配置目录里设置默认 Python 版本，不在当前项目目录生成文件）。项目目录的 `.python-version` 优先级高于全局设置。
- **检查当前 pin 了哪个版本**：直接 `uv python find` 可以查看当前目录规则下 uv 最终找到并会使用的解释器路径，排查版本没切过来时跑这条一查便知。

同时别忘了把 `.python-version` 当普通文本配置文件纳入版本控制：它不是环境垃圾，不像 `.venv` 虚拟环境目录需要写进 `.gitignore`（`.venv` 才是真正不该提交的），提交 `.python-version` 后新同事 clone 下来跑第一句 `uv run` 就能自动对齐到和你一样的 Python 版本。
