---
title: "批处理：set /p 读输入，set /a 做计算"
slug: cmd-set-p-input
summary: "set /p 交互读用户输入，set /a 直接算数，小工具脚本的两大件。"
category: terminal-shell
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-11-20
publishedAt: 2026-11-20
tags: [cmd, 批处理, 脚本]
draft: true
---

## 操作

```bat
set /p name=请输入名字：
echo 你好，%name%

set /a sum=3+4*2
echo %sum%

set /a "n=(%n%+1)%%10"
```

`set /a` 支持 `+ - * / %`、括号与位运算；`set /p` 从键盘或重定向（`< file`）读入一行。

## 注意事项

- `set /a` 只算整数，小数直接截断。
- 读入的值带空格也能原样保留，比较时记得加引号。
- 已实测：脚本内交互输入与算术展开均按预期输出。
