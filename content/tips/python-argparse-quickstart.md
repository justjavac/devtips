---
title: 'Python：用标准库 argparse 写带参数的脚本'
slug: python-argparse-quickstart
summary: '不用第三方库，15 行给 Python 脚本加上位置参数、可选参数和帮助说明。'
category: dev-basics
tools: ['python']
toolVersion: 'Python 3.13'
verifiedAt: 2025-10-29
publishedAt: 2025-10-29
tags: ['Python', 'CLI', '入门']
draft: true
---

## 操作

```python
import argparse

parser = argparse.ArgumentParser(description="批量问候工具")
parser.add_argument("name", help="要问候的名字")
parser.add_argument("-n", "--count", type=int, default=1, help="重复次数")
args = parser.parse_args()

for _ in range(args.count):
    print(f"Hello, {args.name}")
```

执行 `python hello.py DevTips -n 3`，或 `python hello.py -h` 看自动生成帮助。

## 注意事项

- 参数名 `_` 自动映射为属性名（如 `--dry-run` 对应 `args.dry_run`）。
- 已实测：本机 Python 3.13 运行 argparse 脚本输出正常。
