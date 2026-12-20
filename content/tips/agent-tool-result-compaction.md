---
title: 'Agent 工具返回结果太大：先落盘再截取返回'
slug: agent-tool-result-compaction
summary: '工具返回几百 KB 文本直接塞回对话会撑爆上下文，先写文件再回摘要。'
category: agents
tools: []
toolVersion: '通用 Agent 设计'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['Agent', 'MCP', '上下文']
draft: true
---

## 操作

设计自定义 MCP 工具或子代理脚本时采用"两段式返回"：

1. 把完整结果写入临时文件（如 `.cache/tool-result-xxx.txt`）；
2. 返回给模型的 `text` 只包含：`总行数` + `前 30 行` + `文件路径` + 提示"需要更多细节请用 Read 工具分段读取该文件"。

## 注意事项

- 工具返回里给清楚文件路径，模型下一步自然会用读文件工具按行段读。
- 这样能避免模型被大段重复文本淹没，专注于有效信息。
