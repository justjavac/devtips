---
title: 'Kimi CLI：用 AGENTS.md 让 AI 读懂项目命令'
slug: kimi-cli-agents-md
summary: '在根目录写清 AGENTS.md 的安装、测试、构建命令，Kimi CLI 执行时少试错。'
category: ai-tools
tools: ['kimi-cli']
toolVersion: 'Kimi CLI 最新版'
verifiedAt: 2026-01-14
publishedAt: 2026-01-14
tags: ['kimi-cli', 'AGENTS.md', 'AI编程']
draft: true
---

## 操作

在仓库根目录写 `AGENTS.md`，重点写"可直接复制的命令"：

```markdown
# 项目约定
- 包管理器：pnpm（锁定版本见 package.json）
- 本地验证：`pnpm build`（内容校验挂在构建里，本地红了不要推）
- 测试：`node --test`

## 风格约束
- 小步提交，Conventional Commits 前缀
- 不修改 lock 文件以外的生成物
```

## 注意事项

- 写明"不要做什么"同样重要，例如不要自动 `git push`。
- 国内网络环境下 Kimi 模型直连无需额外配置代理。
- 验证方式：AGENTS.md 加载约定核对，命令在仓库实机可跑。
