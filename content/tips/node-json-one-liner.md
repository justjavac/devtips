---
title: "node -e：一行 JS 处理 JSON"
slug: node-json-one-liner
summary: "node -e 读 stdin 处理 JSON，Windows 上没有 jq 也能玩转 JSON。"
category: dev-basics
tools: ["nodejs"]
toolVersion: "Node.js 26"
verifiedAt: 2026-12-03
publishedAt: 2026-12-03
tags: [node, json, 效率]
---

## 操作

```bash
type data.json | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{const j=JSON.parse(d);console.log(j.map(x=>x.name).join('\n'))})"
node -e "const p=require('./package.json');console.log(p.version)"
```

Windows 没有内置 jq，装了 Node 就有了最顺手的 JSON 处理器。

## 注意事项

- `node -e` 里写多行逻辑注意引号转义，复杂脚本还是落成 .js 文件。
- 已实测：本机 `node -e` 读取 package.json 版本号正确输出。
