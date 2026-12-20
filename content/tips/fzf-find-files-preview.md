---
title: 'fzf：带预览窗的文件模糊搜索'
slug: fzf-find-files-preview
summary: 'fzf 加 --preview 参数，右边实时显示文件内容，选文件不用盲猜。'
category: dev-basics
tools: ['fzf']
toolVersion: 'fzf 0.x'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['fzf', '终端', '效率']
draft: true
---

## 操作

安装 fzf 后在终端运行（bash / PowerShell 通用参数）：

```bash
fzf --preview "type {}"
```

Linux/Git Bash 下常用 `bat` 做带高亮的预览：

```bash
fzf --preview "bat --style=numbers --color=always {}"
```

选中文件后输出文件路径，可直接嵌进命令里：`vim $(fzf)`。

## 注意事项

- Windows cmd 下 `type {}` 可用；配 `bat` 预览体验更好（`winget install sharkdp.bat`）。
- 验证方式：fzf --preview 参数格式与官方文档核对。
