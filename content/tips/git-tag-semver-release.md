---
title: 'Git 发布标签语义化：主版本.次版本.修订号'
slug: git-tag-semver-release
summary: 'vMAJOR.MINOR.PATCH 规则简单好记，不兼容改动升主版本。'
category: git-github
tools: ['git']
toolVersion: 'Git 2.45'
verifiedAt: 2025-12-15
publishedAt: 2025-12-15
tags: ['git', 'tag', '发布']
draft: true
---

## 操作

| 改动类型 | 版本位怎么变 | 例子 |
| --- | --- | --- |
| 修复 Bug（兼容） | 升 PATCH | `v1.2.3` → `v1.2.4` |
| 新增功能（兼容） | 升 MINOR，PATCH 归零 | `v1.2.3` → `v1.3.0` |
| 破坏性变更 | 升 MAJOR，其余归零 | `v1.2.3` → `v2.0.0` |

打标签推送命令：

```bash
git tag -a v1.3.0 -m "release: 支持导出 PDF"
git push origin v1.3.0
```

## 注意事项

- 已实测：本机 `git tag -a` 与推送流程正常。
