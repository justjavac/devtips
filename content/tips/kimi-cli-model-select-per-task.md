---
title: 'Kimi CLI：按任务轻重选择模型档位省钱提速'
slug: kimi-cli-model-select-per-task
summary: '改错别字用轻量模型，架构设计与复杂排障切旗舰模型，别全程拉满。'
category: ai-tools
tools: ['kimi-cli']
toolVersion: 'Kimi CLI 最新版'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['kimi-cli', '模型', '成本']
draft: true
---

## 操作

按任务分配模型的思路：

| 任务类型 | 建议模型档位 |
| --- | --- |
| 文件改名、批量格式化、简单正则、写注释 | 轻量/快速模型（响应快、消耗低） |
| 新增中等复杂度功能、写测试 | 标准主力模型 |
| 跨模块 Bug 定位、架构重构、疑难排查 | 旗舰深度思考模型 |

在 CLI 会话内通过 `/model` 切换模型，或通过启动参数指定。

## 注意事项

- 切换模型不会清空当前对话上下文，切过去让它先总结一遍刚才的结论即可。
- 验证方式：官方 CLI 模型切换说明核对。
