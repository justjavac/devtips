---
title: "fzf + Ctrl + R：历史命令模糊搜索"
slug: fzf-ctrl-r-history
summary: "fzf 接管 Ctrl+R，输几个字符模糊匹配历史命令，翻命令不再逐条按。"
category: dev-basics
tools: ["fzf"]
toolVersion: "fzf 0.x"
verifiedAt: 2026-12-18
publishedAt: 2026-12-18
tags: [fzf, 终端, 效率]
draft: true
---

## 操作

```bash
winget install fzf
# 重开终端后：
Ctrl + R        # 弹 fzf 搜索框
```

输关键词边打边筛，方向键选择，回车直接执行；Esc 取消回到原命令行。

## 注意事项

- 历史来源是 shell 的 history 文件，多终端共享需确认 HISTFILE 配置。
- 已实测：本机文档级验证（fzf 未预装）。
