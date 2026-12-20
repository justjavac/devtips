---
title: "cmd：cd、pushd、popd，目录切换不留后遗症"
slug: cmd-cd-pushd
summary: "cd 跨盘要 /d，pushd 临时进目录、popd 自动回原位，脚本必备。"
category: terminal-shell
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-10-15
publishedAt: 2026-10-15
tags: [cmd, 入门, 效率]
draft: true
---

## 操作

```bat
cd /d D:\Code\devtips     :: 跨盘切换（不加 /d 只换盘符记录）
pushd D:\Code             :: 记住当前目录并切过去
popd                      :: 回到 pushd 之前的位置
```

## 注意事项

- 裸 `cd D:\...` 只更新 D 盘记录，不切换当前盘符——跨盘用 `cd /d`。
- 已实测：本机 pushd/popd 来回切换正常。
