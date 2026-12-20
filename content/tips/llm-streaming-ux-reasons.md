---
title: '为什么 AI 产品都要做"流式打字机输出"'
slug: llm-streaming-ux-reasons
summary: '流式输出不减少总生成时间，但大幅降低用户等待的焦虑感。'
category: llm-dev
tools: []
toolVersion: '通用 LLM'
verifiedAt: 2025-11-24
publishedAt: 2025-11-24
tags: ['LLM', '流式输出', '体验']
draft: true
---

## 操作

非流式：模型把整段写完（比如 15 秒）再一次性返回，前 15 秒用户盯着转圈。

流式：模型生成前几个 token 就推给浏览器（首字延迟 TTFT 往往 1 秒左右），后面的边生成边显示。

开发上的对应点：

- 后端接口记得设置响应头 `Content-Type: text/event-stream`、`Cache-Control: no-cache`；
- 反向代理（Nginx 等）有时默认缓冲响应导致不流式，需要关闭缓冲。

## 注意事项

- 如果前端突然变成"卡 10 秒然后全出来"，先查 Nginx `X-Accel-Buffering: no` 或网关缓冲设置。
