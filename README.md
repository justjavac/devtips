# DevTips

写给开发者的每日实测技巧站。每条技巧 1–3 分钟读完，经过实机验证并标注工具版本与实测日期。

- 线上站点：<https://devtips.cn>
- GitHub 仓库：<https://github.com/justjavac/devtips>
- 内容形态：技巧文章（`content/tips/*.md`）+ 月刊（`content/issues/YYYY-MM.md`）+ 工具档案与栏目（JSON）

## 技术栈

- **构建**：Rsbuild（Rspack）+ 自定义 SSG 插件 `plugins/rsbuild-plugin-content.mjs`
- **样式**：Tailwind CSS v4 + Basecoat
- **内容解析**：gray-matter + markdown-it + Shiki（语法高亮）
- **客户端**：原生 JS（主题切换、搜索浮层 `⌘K` / `Ctrl+K`、代码复制），无前端框架，页面全部为构建期静态 HTML

## 快速开始

环境要求：Node.js ≥ 22、pnpm（项目锁定 `pnpm@12.21.0`）。

```bash
pnpm install          # 安装依赖
pnpm dev              # 本地开发（内容改动刷新即生效）
pnpm build            # 构建到 dist/（含内容校验，内容不合法直接失败）
pnpm preview          # 预览 dist/ 构建产物
pnpm new              # 交互式新建技巧文章骨架（支持管道输入）
```

`pnpm new` 非交互用法见 [.agents/skills/add-content/SKILL.md](.agents/skills/add-content/SKILL.md)。

## 内容目录

```
content/
├── tips/<slug>.md          # 技巧文章（每篇一个技巧）
├── issues/YYYY-MM.md       # 月刊（正文首段作列表摘要）
├── about.md                # 关于页
├── categories.json         # 栏目登记（slug / name / desc）
└── tools.json              # 工具登记（slug / name / desc / url / pricing / availability）
```

### 新增一篇技巧

在 `content/tips/<slug>.md` 创建 Markdown（或用 `pnpm new`），frontmatter 示例：

```markdown
---
title: "Windows：Win + V 唤醒剪贴板历史"
slug: win-clipboard-history
summary: "Win+V 打开剪贴板历史，多条复制记录随贴，常用内容可固定。"
category: dev-basics
tools: []
toolVersion: "Windows 10 / 11"
verifiedAt: 2026-11-15
publishedAt: 2026-11-15
tags: [windows, 剪贴板]
---

## 操作

具体步骤与命令……

## 注意事项

边界与坑点……
```

核心规则：

- `slug` 只允许小写字母、数字、连字符且全站唯一，与文件名一致；`summary` ≤ 60 字。
- `category` 与 `tools` 必须先在 `categories.json` / `tools.json` 中登记（`tools` 没有可写 `[]`）。
- `verifiedAt` 必须实机验证后如实填写，不可写占位日期。
- 正文至少包含一个 `## ` 二级标题；`summary` 会自动渲染成页首结论，正文无需重复抄写。

完整的规范、月刊与工具登记格式、常见校验错误见 [add-content skill](.agents/skills/add-content/SKILL.md)。

## 路由结构

所有路由由 `src/render/index.js` 的 `buildRoutes` 生成，开发模式通过 middleware 按需渲染，生产构建一次性写入 `dist/`：

| 路径 | 内容 |
| --- | --- |
| `/` 与 `/page/:n/` | 最新技巧（每页 10 条，纯静态分页） |
| `/tips/:slug/` 与 `index.md` | 技巧详情页与 Markdown 原文 |
| `/categories/`、`/categories/:slug/`（及 `/page/:n/`） | 栏目索引与聚合页（每页 10 条静态分页） |
| `/tools/`、`/tools/:slug/`（及 `/page/:n/`） | 工具索引与详情（含技巧列表，每页 10 条静态分页） |
| `/tags/`、`/tags/:tag/`（及 `/page/:n/`） | 标签索引与聚合页（每页 10 条静态分页） |
| `/issues/`、`/issues/:month/` | 月刊索引与详情 |
| `/feed.xml`、`/sitemap.xml` | RSS（最新 20 条）与全站 sitemap |
| `/search-index.json`、`/llms.txt` | 前端搜索数据源与 AI 友好索引 |

## 目录结构

```
├── content/                    # 全部内容与元数据
├── plugins/rsbuild-plugin-content.mjs  # Rsbuild SSG 插件（dev middleware + build 写入）
├── scripts/
│   ├── lib/                    # content.mjs（加载与校验）、markdown.mjs、seo.mjs
│   └── new-tip.mjs             # pnpm new 脚手架
└── src/
    ├── main.js                 # 客户端入口（样式 + theme/search/copy）
    ├── js/                     # 浏览器端原生交互模块
    ├── styles/                 # Tailwind + Basecoat + 站点样式
    └── render/                 # 构建期 HTML 模板（layout / components / pages）
```

## 贡献与 CI

1. 新增/修改内容遵循上面的规则（建议交给 `add-content` skill 执行）。
2. 提交前本地运行 `pnpm build`（含内容校验）确保通过。
3. 使用 `feat(content): …` 或 `fix(content): …` 等 Conventional Commits 格式提交 PR。
4. GitHub Actions（`.github/workflows/ci.yml`）在 push 到 `main` 和 PR 时自动运行 `pnpm build`。
