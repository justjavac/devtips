---
title: "Codex：立项第一句提示词，先搜 GitHub 有没有现成轮子"
slug: codex-prior-art-search
summary: "正式开发前让 Codex 先搜 GitHub 同类项目并分析不足，站在巨人肩膀上省一半工期。"
category: workflow
tools: ["codex"]
toolVersion: "Codex CLI（2026-11）"
verifiedAt: 2026-11-15
publishedAt: 2026-11-15
tags: [codex, 提示词, 项目管理]
draft: true
---

## 操作

项目正式立项前，先给 Codex 加一句话：

> 搜索 GitHub 公开仓库，看看有哪些类似项目已经被开发出来，目前仍在维护且做得很好；再分析这些项目还有哪些不足。

效果立竿见影：框架、地基、水电线路别人都铺好了，你把精力投入真正要专攻的方向——不亚于新手直接继承老玩家满级账号。

找灵感也可以分平台：抖音看视觉冲击强的设计、小红书看概念、技术社区看基本功扎实的实现。做完记得给借鉴的项目点颗 Star。

## 注意事项

- 借鉴的是思路与架构，**LICENSE 要合规**（GPL 代码不能直接混进闭源项目）。
- 仍要评估目标项目的维护活跃度——借鉴一个 abandoned 项目等于接手它的债。
- 它分析"不足"时会带主观色彩，重要判断自己再过一遍 issue 区。
