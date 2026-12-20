---
title: 'uv tool / uvx：免安装运行 Python 命令行工具'
slug: uv-tool-run-uvx
summary: 'uvx 直接拉取并运行 ruff 等 Python CLI 工具，不污染当前项目依赖。'
category: dev-basics
tools: ['uv']
toolVersion: 'uv 0.12.5'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['uv', 'cli']
---

想临时用一下 `ruff`、`httpie`、`poetry` 这类 Python 命令行工具，又不想往项目 venv 或全局 Python 里装依赖，`uvx` 一条命令搞定。

## 实测记录：运行后能拿到版本，但不占全局工具列表

直接执行 `uv tool run ruff --version`（简写形式就是 `uvx ruff --version`），然后紧接着执行 `uv tool list` 查看已安装工具列表，对比「临时运行」和「常驻安装」的区别。

```powershell
uv tool run ruff --version
```

```text
ruff 0.17.8
```

```powershell
uv tool list
```

```text
No tools installed
```

![uv tool / uvx：免安装运行 Python 命令行工具 终端实测输出截图](/images/uv-tool-run-uvx-output.png)

输出里只有两行，但信息很明确：

1. `uv tool run` 成功运行并返回了 `ruff 0.17.8`（包已被 uv 拉到缓存环境中执行）；
2. 紧接着 `uv tool list` 输出 `No tools installed`——说明这次运行**没有**把 ruff 注册成全局常驻工具，它的运行环境只存在于 uv 的缓存目录里。

什么时候用 `uvx`、什么时候用 `uv tool install`：

| 场景 | 命令 | 之后直接敲 `ruff` 能运行吗 | 占用情况 |
|---|---|---|---|
| 偶尔跑一次、在 CI 里临时检查代码 | `uvx ruff check .` | 不能（每次都要带 `uvx`） | 只用 uv 缓存 |
| 每天都要用的开发工具 | `uv tool install ruff` | 能（`%USERPROFILE%\.local\bin` 在 PATH 里时） | 写入全局 bin 目录 |

如果包名和命令名不一致（例如包装叫 `httpie`、命令叫 `http`），记得加 `--from httpie` 明确指定提供命令的包名；指定特定版本则用 `uvx ruff@0.8.0 check .` 这类写法。

## 和 `uv pip install` / `uv tool install` 的区别

| 命令 | 装到哪里 | 之后怎么调用 | 适用场景 |
|---|---|---|---|
| `uvx <cmd>`（即 `uv tool run`） | uv 的缓存隔离环境 | 每次敲 `uvx <cmd>` | 偶尔用一次、CI 里跑一次、试用新工具 |
| `uv tool install <pkg>` | 全局 bin 目录（Windows 默认 `%USERPROFILE%\.local\bin`，可用 `uv tool dir --bin` 查） | 直接敲 `<cmd>`（不加 uvx） | 每天都要用，希望终端直接执行 |
| `uv pip install <pkg>` | **当前激活的虚拟环境** | 激活 venv 后调用 | 这是项目的代码依赖或开发依赖 |

本机（uv 0.12.5）实际运行了 `uv tool run ruff --version`：

1. 首次运行自动从 PyPI 拉取 `ruff`（约 10 MiB），提示 `Installed 1 package`，随后输出 `ruff 0.17.8`。
2. 紧接着执行 `uv tool list`，输出仍然是 `No tools installed`。

这正说明 `uv tool run` / `uvx` **不会**把工具注册成全局常驻命令，只是把运行环境缓存在 uv cache 里；下次再跑同一个版本会命中缓存直接启动。

## 常用管理命令

```bash
uv tool list                     # 查看通过 uv tool install 常驻安装的工具
uv tool install ruff             # 常驻安装到用户 bin 目录
uv tool upgrade ruff             # 升级某个常驻工具
uv tool uninstall ruff           # 卸载常驻工具

# 查看 uvx 运行选项（--from / --with / --python 等）
uv tool run --help
```

## 注意事项

- **离线或弱网环境第一次跑会卡住**：`uvx` 需要先在本地缓存或 PyPI 找到对应包。CI 里追求极致启动速度且每次跑同一版本，可以在镜像构建阶段先跑一次 `uvx` 预热缓存，再改用 `uv tool install`。
- **包名 ≠ 命令名**时务必写 `--from`：例如包装名叫 `httpie`，可执行命令叫 `http`；不写 `--from` 直接 `uvx http` 会去 PyPI 找名叫 `http` 的另一个包。
- **Python 版本敏感的工具**：可以加 `-p 3.12`（或 `--python 3.12`）指定用哪个解释器创建临时运行环境（uv 本地没有该版本时会尝试自动下载受管理的 Python）。
- **想让缓存里的工具升级到最新版**：加 `--refresh`（如 `uvx --refresh ruff check .`）强制刷新缓存数据重新解析；只想刷新某一个包可用 `--refresh-package ruff`。以上 `--from`、`--with`、`--python`、`--refresh` 均已核对 `uv tool run --help`（uv 0.12.5）确认。
