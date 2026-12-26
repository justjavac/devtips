# DevTips 项目指南

面向开发者的实战技巧手册（精选发布站）。Rsbuild + Tailwind CSS v4 + Basecoat + 原生 JS，自建 SSG 插件构建到 `dist/`。内容全部在 `content/`（Markdown + JSON），构建时统一校验并生成页面。

## 常用命令

- `pnpm dev` — 本地开发（`content/` 改动刷新浏览器即生效）
- `pnpm build` — 构建（**含内容校验**，内容不合法直接失败）
- `pnpm preview` — 预览构建产物
- `pnpm new` — 交互式新建技巧文章骨架（支持管道输入，见 skill）
- `pnpm run audit:links` — 构建后审计：检查 `dist/` 全部 HTML 内部死链（含页内与跨页 `#` 锚点存在性校验）、sitemap 与实际页面一一对应、搜索索引条数一致、`dist/` 总体积不超过 150 MB（150,000,000 字节硬上限，超限直接失败）（**注意用 `pnpm run audit:links`，不要写 `pnpm audit`——后者是 pnpm 内置安全审计命令**）

环境：Node.js ≥ 22，`packageManager` 锁定 `pnpm@12.21.0`。若 agent shell 找不到 `pnpm` 或 `node`，先补充 PATH（Windows 常见位置：`%APPDATA%\npm`、`C:\Program Files\nodejs`、`%LOCALAPPDATA%\pnpm`）。

## 精选发布与聚合页门槛（内容质量底线）

本站实行**精选公开发布**（为了规避批量薄内容导致的低质量收录与广告审核低价值判定）：

- `content/tips/<slug>.md` 支持可选 frontmatter `draft: true`：标为草稿的文章**只保留在 Git 仓库中，不生成页面、不进栏目/工具/标签列表、不进 sitemap / RSS / `search-index.json` / `llms.txt`、也不出现在相关推荐或上下篇链接里**。新写或尚未充分验证与扩写的候选文章请先加 `draft: true`。
- **只有去掉 `draft`（或 `draft: false`）的文章才会公开发布**。把草稿转为公开发布前，必须在本机实际执行过文中技巧与命令、补充完整步骤与真实运行输出、填写真实 `verifiedAt` 和具体 `toolVersion`（禁止写「最新版」「1.x」等模糊版本），且不能是他人问答的简单改写。
- 聚合页最小篇数门槛定义在 `src/render/policy.js`（栏目/工具/标签均 ≥3 篇，月刊单期 ≥5 篇且公开期数 ≥2 期）：不达门槛的栏目、工具、标签、月刊**不生成独立页面、不进索引、不进 sitemap**，文章上对应的工具/栏目徽章自动降级为纯文本 `<span>`，保证全站零内部死链。

## 渲染与路由架构

- **无前端路由框架、无 MPA 模板引擎**：HTML 由 `src/render/` 下的纯函数模板生成。
- **客户端入口位于 `src/client/main.js`**（样式 + theme/search/copy），配置在 `rsbuild.config.ts` 的 `source.entry`。
  - **严禁把入口移回 `src/main.js`**：EdgeOne Makers 的 `@edgeone/is-spa` 源码检测按固定文件名找 `src/main.js` 单入口，会误判本项目为 SPA 并生成 `/* → /index.html` 回退路由，导致线上所有未知路径（含 `/ads.txt`）返回 HTTP 200 的首页 HTML（全站 soft 404）。放在 `src/client/main.js` 时源码检测为非 SPA，平台会用根目录 `404.html` 返回真实 HTTP 404。
- `plugins/rsbuild-plugin-content.mjs`：
  - dev：`onBeforeStartDevServer` 注册 middleware，按请求路径调用 `buildRoutes(site, assets)` 按需渲染；
  - build：`onAfterBuild` 从 manifest 读取带 hash 的静态资源路径，把所有路由写入 `dist/`。
- 新增页面类型或分页时改 `src/render/index.js` 的 `buildRoutes`；站点常量（名称、域名、GitHub、作者与联系邮箱）改 `src/render/site.js`。
- **列表页均为纯静态分页**：首页与公开栏目、工具、标签详情页每页 10 条（`PAGE_SIZE` 在 `src/render/index.js`），共用 `src/render/components/pagination.js`，带页码导航与 `rel="prev"/"next"`。`sitemap.xml` 直接从 `buildRoutes` 实际生成的 HTML 路由（排除 `404.html`）生成，与磁盘产物一一对应。
- **图片与分享卡片**：正文 PNG 图片在 `scripts/lib/images.mjs` 构建时自动注入真实 `width`/`height`（读取 IHDR）与 `decoding="async"` 防 CLS；社交分享默认封面为 `public/images/og-cover.png`（1200×630），文章有首图时自动作为 `og:image`（`summary_large_image`）。文章标签仅链接 `site.byTag` 中已有公开页的标签（≥3 篇），不产生孤儿页或死链。
- **文章页「本文目录」TOC**：`src/render/pages/tip.js` 在文章 `<h2>` 二级标题数 ≥4 时自动生成静态可折叠 `<details class="tip-toc" open>`（锚点取自 Markdown 渲染出的真实标题 `id`），插在结论 callout 与正文之间；锚点有效性由 `scripts/audit-links.mjs` 在构建后强制检查。

## 合规页面与广告配置

- `content/about.md`（关于与验证标准）、`content/privacy.md`（隐私政策，含 Google 广告 Cookie 披露）、`content/contact.md`（联系我们）是纯 Markdown，分别渲染到 `/about/`、`/privacy/`、`/contact/`；页脚全站固定展示这三个链接。
- 修改联系邮箱时需同步修改三处保持一致：`src/render/site.js` 的 `contactEmail`、`content/contact.md` 与 `content/privacy.md`。
- Google AdSense 发布商 ID 默认配置在 `src/render/site.js`（当前 `ca-pub-5061364613986259`，公开标识可直接入库），支持环境变量 `ADSENSE_CLIENT` / `ADSENSE_PUB_ID` 覆盖：
  - 配置合法 ID 时：所有页面 `<head>` 静态输出 AdSense 脚本（SSG 直接可见），并生成 `/ads.txt`（`google.com, pub-..., DIRECT, f08c47fec0942fa0`，文本格式）。
  - 显式配为空或移除默认 ID 时：不输出广告代码、不生成 `/ads.txt`（线上未命中返回真 404）。**不要写入编造或测试用的 `pub-` ID**。
  - **404 页不投广告**：`layout` 支持参数 `allowAds`（默认 `true`），`notFoundPage` 传 `allowAds: false` 与 `robots: 'noindex, follow'`（Google 政策禁止在 404 错误页投放广告；新增非内容/错误页面时也传 `allowAds: false`）。`audit:links` 会强制检查 `404.html` 无 `adsbygoogle` 及全站无诱导点击广告文案。
- `public/robots.txt` 已显式放行 `*`、`Mediapartners-Google`、`AdsBot-Google`。**不要**在 `robots.txt` 里 `Disallow` 已下线旧文章的 URL 或 `.md` 文件——让它们能被爬虫访问并读到真实 HTTP 404 或 `noindex` 头。
- 根目录 `edgeone.json` **只配置 `headers`**：给 `/tips/:slug/index.md` 下发 `X-Robots-Tag: noindex`，避免 Markdown 原文副本（含 YAML frontmatter）被搜索引擎当成重复内容索引。**不要在 `edgeone.json` 里加 `rewrites` 指向 `/index.html`**（会触发 SPA soft 404，`audit:links` 已做拦截）。

## 添加内容

任何内容改动（新增技巧文章、月刊、栏目、工具登记、修改关于页）**必须使用 `add-content` skill**（`.agents/skills/add-content/SKILL.md`）。核心规则速览：

- 技巧文章在 `content/tips/<slug>.md`，必填 frontmatter：title / slug / summary(≤60字) / category / toolVersion / verifiedAt / publishedAt；可选 `draft: true` 暂存仓库不发布；可选 `updatedAt: YYYY-MM-DD`（≥ publishedAt）记录后续内容校订/扩充日期，用于页尾「内容更新」、`dateModified` 与 sitemap `lastmod`（不改动原 `publishedAt` 与 `verifiedAt`）。
- slug 只允许小写字母、数字、连字符，全站唯一；category 与 tools 必须先在 `categories.json` / `tools.json` 登记（tools 为空写 `[]`）。
- 正文至少一个 `## ` 二级标题；`summary` 会自动渲染成页首「核心结论」callout，正文开头不要再重复抄写。
- `verifiedAt` 必须实机验证后如实填写，禁止占位日期；公开发布的文章 `verifiedAt` 不能晚于 `publishedAt`。
- 标签优先用简洁的英文技术标签（如 `git`、`powershell`、`wsl`、`curl`、`nodejs`、`network`），避免中文标签 URL 百分号编码与磁盘目录名不一致的问题；月刊在 `content/issues/YYYY-MM.md`。

### 写入时容易踩的坑（务必避开）

1. **代码块语言**：用 `text` / `ini` / `bash` / `bat` / `powershell` / `json` / `javascript` / `yaml` 等已验证语言；`gitignore`、`gitattributes`、`sshconfig` 等未注册语言名会报 `ShikiError`，改用 `text` 或 `ini`。
2. **YAML 摘要转义**：`summary` 在双引号字符串里不要写 `\$`；含引号或 `$` 时直接换用单引号 YAML。
3. **新登记的工具/栏目先落盘**：文章引用了 `tools` / `category`，提交时连同 `tools.json` / `categories.json` 一起提交。
4. **Git 本机提交 Hook**：本机存在全局 Git Hook 强制作者为 `迷渡 <justjavac@gmail.com>`。临时测试脚本若需在临时目录建仓库，用 `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null` 仅在测试进程环境跳过 hooks，**不要修改用户的全局 Git hooks 配置**。

## 提交与 CI

- 小步提交，使用 `chore/feat/docs/ci` 等 conventional 前缀，内容文章用 `feat(content)`。
- push 前必须先跑通 `pnpm build`，建议同时跑 `pnpm run audit:links`；本地红了不要推。
- push 到 `main` 或 PR 会触发 GitHub Actions 依次执行 `pnpm build` 和 `pnpm run audit:links`。
