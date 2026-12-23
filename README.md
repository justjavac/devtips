# DevTips

面向开发者的实战技巧手册。公开发布的文章均经本机实测验证，标明验证环境、工具版本与适用边界；候选笔记以草稿形式保留在仓库中，完善后再发布。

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
├── issues/YYYY-MM.md       # 月刊（正文首段作列表摘要；满足门槛才公开）
├── about.md                # 关于页
├── privacy.md              # 隐私政策页（含 Google 广告 Cookie 披露）
├── contact.md              # 联系我们页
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
- `verifiedAt` 必须实机验证后如实填写，不可写占位日期，且不晚于 `publishedAt`。
- 可选 `updatedAt: YYYY-MM-DD`（须 ≥ `publishedAt`）：后续实质扩充/校订文章时填写真实更新日期，用于页尾「内容更新」、`dateModified`、sitemap `lastmod` 与搜索结果日期，不改动原 `publishedAt` 与 `verifiedAt`。
- 正文至少包含一个 `## ` 二级标题；`summary` 会自动渲染成页首结论，正文无需重复抄写；`##` 小节数 ≥4 时文章页会自动生成可折叠「本文目录」锚点导航。
- **`draft: true` 草稿不发布**：未精修或尚未本机验证完的文章先加 `draft: true`（只保留在仓库中，不生成页面、不进列表/sitemap/搜索索引）。达到精选实测标准后去掉 `draft` 再上线。
- **聚合页最小篇数门槛**：栏目、工具、标签在已发布文章数 ≥3 篇时才生成公开页面（`src/render/policy.js`）；月刊需单期 ≥5 篇且公开期数 ≥2 期才公开。未达标聚合项不生成页面、不进索引，文章上的徽章自动渲染为纯文本以避免死链。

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
| `/issues/`、`/issues/:month/` | 月刊索引与详情（仅在满足月刊公开门槛时生成） |
| `/about/`、`/privacy/`、`/contact/` | 关于本站、隐私政策、联系我们（页脚全站展示入口） |
| `/feed.xml`、`/sitemap.xml` | RSS（最新 20 条公开文章）与全站 sitemap（直接由实际 HTML 路由生成，与实际产物 1:1 对应） |
| `/search-index.json`、`/llms.txt` | 前端搜索数据源与 AI 友好索引 |

## 目录结构

```
├── content/                    # 全部内容与元数据
├── plugins/rsbuild-plugin-content.mjs  # Rsbuild SSG 插件（dev middleware + build 写入）
├── scripts/
│   ├── lib/                    # content.mjs（加载与校验、draft 过滤）、markdown.mjs、seo.mjs
│   ├── audit-links.mjs         # 构建产物内部死链（含 `#` 锚点）与 sitemap 一致性审计（pnpm run audit:links）
│   └── new-tip.mjs             # pnpm new 脚手架
└── src/
    ├── client/main.js          # 客户端入口（样式 + theme/search/copy）
    ├── js/                     # 浏览器端原生交互模块
    ├── styles/                 # Tailwind + Basecoat + 站点样式
    └── render/                 # 构建期 HTML 模板（layout / components / pages）
```

## EdgeOne Makers 托管与 404 行为

线上托管在 EdgeOne Makers。平台会用 `@edgeone/is-spa` 对源码做启发式检测来决定未命中路径回退到 `/index.html` 还是 `404.html`：

- 若入口文件叫 `src/main.js`，会被误判为单入口 SPA，导致**所有未知 URL 和缺失文件（含 `/ads.txt`）都返回 HTTP 200 的首页 HTML**（soft 404）。
- 因此本项目客户端入口固定放在 **`src/client/main.js`**（配置在 `rsbuild.config.ts`），使平台识别为非 SPA 并用根目录 `404.html` 响应真实 HTTP 404。**不要把它移回 `src/main.js`。** `robots.txt` 中也只放行爬虫，不 `Disallow` 已下线旧文章 URL 或 `.md` 文件，以便 Google 正常抓取 404 并清理旧索引、读取 `.md` 的 noindex 头。

搜索与重复内容的额外配置：

- 根目录 `edgeone.json` **只配置 `headers`**，给 `/tips/:slug/index.md` 下发 `X-Robots-Tag: noindex`，避免 Markdown 原文副本（含 YAML frontmatter）被当作重复内容索引；不要在其中添加指向 `/index.html` 的 `rewrites`（`audit:links` 会拦截这类 SPA 回退回归）。
- 公开文章的实测终端截图是预先生成并提交到 `public/images/` 的静态 PNG（内容来自本机真实运行的命令输出），构建时原样拷入 `dist/images/`，CI 的 Linux 构建环境不需要浏览器。

## 接入 Google AdSense（广告代码与 ads.txt）

代码位于 `src/render/site.js`、`src/render/layout.js` 和 `src/render/index.js`：

- 站点默认发布商 ID 已配置为 `ca-pub-5061364613986259`（公开标识，对应 `pub-5061364613986259`），随代码一起构建即可生效，**无需手动配置环境变量**。
- 如需更换 ID，可修改 `src/render/site.js` 中的默认值，或用环境变量 `ADSENSE_CLIENT` / `ADSENSE_PUB_ID` 覆盖。
- 构建后效果：
  - 每个页面 `<head>` 中直接静态输出 AdSense 脚本（`adsbygoogle.js?client=ca-pub-...`，审核爬虫读取源码即可看到）；
  - 自动生成 `/ads.txt`，内容为 `google.com, pub-5061364613986259, DIRECT, f08c47fec0942fa0`，Content-Type 为 `text/plain`。
- 本站的广告与索引面向裸域 `https://devtips.cn`（不使用 `www`）；面向欧洲经济区/英国/瑞士访客展示广告时，在 AdSense「隐私权和消息」中开启 Google 认证的同意管理消息（UMP）。

## 贡献与 CI

1. 新增/修改内容遵循上面的规则（建议交给 `add-content` skill 执行）。
2. 提交前本地运行 `pnpm build`（含内容校验）与 `pnpm run audit:links`（内部链接、`#` 锚点与 sitemap 一致性检查）。注意用 `pnpm run audit:links`，不要写 `pnpm audit`（后者是 pnpm 内置安全漏洞审计）。
3. 使用 `feat(content): …` 或 `fix(content): …` 等 Conventional Commits 格式提交 PR。
4. GitHub Actions（`.github/workflows/ci.yml`）在 push 到 `main` 和 PR 时自动运行 `pnpm build` 与 `pnpm run audit:links`。
