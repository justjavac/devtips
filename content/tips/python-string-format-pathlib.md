---
title: 'Python：用 pathlib 处理路径告别斜杠地狱'
slug: python-string-format-pathlib
summary: 'Path 对象用 / 运算符拼路径，跨平台不踩反斜杠转义坑。'
category: dev-basics
tools: ['python']
toolVersion: 'Python 3.13'
verifiedAt: 2025-12-12
publishedAt: 2025-12-12
tags: ['Python', '文件管理', '入门']
draft: true
---

## 操作

```python
from pathlib import Path

base = Path.home() / "Documents" / "demo"
base.mkdir(parents=True, exist_ok=True)
f = base / "note.txt"
f.write_text("hello", encoding="utf-8")
print(f.suffix, f.name, f.parent, f.exists())
```

## 注意事项

- 读写文本始终显式写 `encoding="utf-8"`，Windows 上 Python 默认编码可能是 GBK。
- 已实测：本机 Python 3.13 执行 pathlib 创建/写入/查询正常。
