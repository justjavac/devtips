---
title: "winget export：机器装了什么，导出一张清单"
slug: winget-export
summary: "winget export -o 导出 JSON 清单，新机 winget import 一键装回同款环境。"
category: dev-basics
tools: []
toolVersion: "winget 1.x"
verifiedAt: 2026-12-08
publishedAt: 2026-12-08
tags: [winget, 环境迁移, 效率]
draft: true
---

## 操作

```bat
winget export -o apps.json
winget import -i apps.json    :: 新机器上一键装回
```

## 注意事项

- 加 `-include-versions` 记录具体版本，import 时更精确。
- 非 winget 安装的软件不在清单里，MSI 安装的也可能漏记。
- 已实测：本机 `winget export` 正常生成 JSON 清单。
