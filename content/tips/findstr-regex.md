---
title: "findstr：cmd 自带的文本搜索"
slug: findstr-regex
summary: "findstr /s /i /n 递归搜文件内容，cmd 环境下的 grep 替代。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-12-02
publishedAt: 2026-12-02
tags: [cmd, 搜索, 效率]
draft: true
---

## 操作

```bat
findstr /s /i /n "TODO" *.js          :: 递归搜 js 文件，忽略大小写带行号
findstr /c:"exact phrase" file.txt    :: 按短语精确搜（带空格必须 /c:）
findstr /r "^[0-9]+" file.txt         :: 正则：数字开头的行
findstr /m /s "error" *.log           :: 只列出命中的文件名
```

## 注意事项

- findstr 的正则是"简化版"（不支持 `+`、`?`、分组反向引用），复杂正则用 PowerShell。
- 已实测：本机对临时目录递归搜索结果正确。
