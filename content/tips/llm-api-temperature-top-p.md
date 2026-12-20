---
title: 'temperature 与 top_p：写代码和写文案该设多少'
slug: llm-api-temperature-top-p
summary: '结构化抽取、代码生成调低温度；头脑风暴与文案适当调高，别两个一起乱拧。'
category: llm-dev
tools: []
toolVersion: 'OpenAI 兼容 API'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['LLM', '参数', '入门']
draft: true
---

## 操作

经验参考值（不同模型表现略有差异）：

| 任务 | 推荐设置 |
| --- | --- |
| JSON 抽取、函数参数生成 | `temperature: 0` 或 `0.1` |
| 写代码、修 Bug | `temperature: 0.1` ~ `0.3` |
| 通用问答、总结 | 默认（不传参数）或 `0.5` ~ `0.7` |
| 创意命名、头脑风暴 | `0.8` ~ `1.0` |

## 注意事项

- 通常只调 `temperature`，**不要同时大改 top_p**——两者都管采样随机性，叠加效果难预测。
- 推理类模型（o 系列 / 思考模型）很多忽略或限制 temperature 参数，以官方文档为准。
