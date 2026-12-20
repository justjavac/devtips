---
title: 'Agent Skills 目录结构：SKILL.md + 附属脚本资源'
slug: agent-skill-md-structure
summary: '一个标准 Skill 就是一个文件夹，核心是带 frontmatter 的 SKILL.md。'
category: agents
tools: []
toolVersion: 'Agent Skills 规范'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['Agent', 'Skills', '生态']
draft: true
---

## 操作

标准目录组织：

```text
my-skill/
├── SKILL.md            # 必需：元数据 + 触发后执行的指令正文
├── scripts/            # 可选：可执行脚本，模型按需调用
│   └── extract.mjs
└── references/         # 可选：长参考文档，按需读取不常驻上下文
    └── rules.md
```

`SKILL.md` 头部 frontmatter：

```markdown
---
name: my-skill
description: 当用户需要提取文章摘要时使用（写清楚触发场景）
---
（这里是触发后注入给模型的具体步骤）
```

## 注意事项

- `description` 决定模型什么时候选中它——要写明"什么场景用"，而不只是"这是个什么"。
- 长参考资料放 `references/` 里让模型按需去读，别把 1 万字塞进 SKILL.md 正文。
