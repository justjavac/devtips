---
title: "Node.js：--inspect 浏览器断点调试"
slug: node-inspect
summary: "node --inspect-brk app.js 在浏览器里打断点调 Node，不用满屏 console.log。"
category: dev-basics
tools: ["nodejs"]
toolVersion: "Node.js 26"
verifiedAt: 2026-12-13
publishedAt: 2026-12-13
tags: [node, 调试]
draft: true
---

## 操作

```bash
node --inspect-brk app.js     # 启动即停在首行等待连接
node --inspect app.js         # 不暂停，随时接管
```

1. 终端会给出 `ws://127.0.0.1:9229/...`；
2. 浏览器打开 `chrome://inspect`，点对应目标的 inspect；
3. 在 DevTools 的 Sources 里下断点、看变量、单步。

## 注意事项

- 9229 是默认调试端口，被占用会自动顺延。
- 远程机器记得用 SSH 转发 9229 端口，别直接暴露公网。
- 已实测：本机 `--inspect` 输出调试地址正常。
