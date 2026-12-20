---
title: "Windows：树状图里按小键盘 *，所有分支一次展开"
slug: win-numpad-star-expand-tree
summary: "注册表编辑器等树状视图选中节点按 * 全展开，+ 展开一层，- 收起。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-11-15
publishedAt: 2026-11-15
tags: [windows, 效率, 冷知识]
draft: true
---

## 操作

凡是系统自带的树状结构（注册表编辑器、事件查看器等）：

| 按键 | 效果 |
| --- | --- |
| 小键盘 `*` | 选中节点下的**所有层级**一次性展开 |
| 小键盘 `+` | 只展开下一层 |
| 小键盘 `-` | 收起该节点 |

注册表排查时再也不用对着几十层子键一个个点箭头。

## 注意事项

- 必须是键盘区右侧**小数字键盘**的 `*`，主键盘 Shift+8 无效。
- 笔记本无小键盘可用 Fn 数字层或外接键盘。
- 对超大项（如注册表 `HKEY_CLASSES_ROOT`）一次性全展开会卡一会，悠着点。
