# DevTips 项目指南

写给开发者的每日实测技巧站。Rsbuild + Tailwind CSS v4 + Basecoat + 原生 JS，自建 SSG 插件构建到 `dist/`。内容全部在 `content/`（Markdown + JSON），构建时统一校验并生成页面。

## 常用命令

- `pnpm dev` — 本地开发（`content/` 改动刷新浏览器即生效）
- `pnpm build` — 构建（**含内容校验**，内容不合法直接失败）
- `pnpm preview` — 预览构建产物
- `pnpm new` — 交互式新建技巧文章（支持管道输入，见 skill）

环境：Node.js ≥ 22，`packageManager` 锁定 `pnpm@12.21.0`。若 agent shell 找不到 `pnpm` 或 `node`，先补充 PATH（Windows 常见位置：`%APPDATA%\npm`、`C:\Program Files\nodejs`、`%LOCALAPPDATA%\pnpm`）。

## 渲染与路由架构

- **无前端路由框架、无 MPA 模板引擎**：HTML 由 `src/render/` 下的纯函数模板生成。
- `plugins/rsbuild-plugin-content.mjs`：
  - dev：`onBeforeStartDevServer` 注册 middleware，按请求路径调用 `buildRoutes(site, assets)` 按需渲染；
  - build：`onAfterBuild` 从 manifest 读取带 hash 的静态资源路径，把所有路由写入 `dist/`。
- 新增页面类型或分页时改 `src/render/index.js` 的 `buildRoutes`；站点导航/域名等常量改 `src/render/site.js`。
- **列表页均为纯静态分页**：首页（`/`、`/page/2/`）以及栏目、工具、标签详情页（`/categories/:slug/page/2/`、`/tools/:slug/page/2/`、`/tags/:tag/page/2/`）每页 10 条（`PAGE_SIZE` 定义在 `src/render/index.js`），共用 `src/render/components/pagination.js`，带页码导航与 `rel="prev"/"next"`，并写入 `sitemap.xml`。不再有客户端无限加载或 `/page/:n.json` 接口。

## 添加内容

任何内容改动（新增技巧文章、月刊、栏目、工具登记、修改关于页）**必须使用 `add-content` skill**（`.agents/skills/add-content/SKILL.md`），其中有完整的 frontmatter 规范、脚手架用法和错误速查。核心规则速览：

- 技巧文章在 `content/tips/<slug>.md`，必填 frontmatter：title / slug / summary(≤60字) / category / toolVersion / verifiedAt / publishedAt。
- slug 只允许小写字母、数字、连字符，全站唯一；category 与 tools 必须先在 `categories.json` / `tools.json` 登记（tools 为空写 `[]`）。
- 正文至少一个 `## ` 二级标题，推荐 `## 操作` + `## 注意事项` 结构。
- `summary` 会自动渲染成页首结论 callout，正文开头不要再重复抄写；月刊列表摘要取正文第一段（80 字内）。
- `verifiedAt` 必须实机验证后如实填写，禁止占位日期——这是本站的信誉承诺。
- 月刊在 `content/issues/YYYY-MM.md`（`month` 必须 `YYYY-MM`）；关于页是 `content/about.md`。

### 写入时容易踩的坑（务必避开）

1. **代码块语言**：Shiki 只注册了常用语言，`text` / `ini` / `bash` / `bat` / `powershell` / `json` / `javascript` 等可用；`gitignore`、`gitattributes`、`sshconfig` 等未注册的语言名会导致构建报 `ShikiError`，改用 `text` 或 `ini`。
2. **YAML 摘要转义**：`summary` 在双引号字符串里，`$` **不要**写 `\$`（会报 `unknown escape sequence`）；Windows 反斜杠路径要注意双反斜杠，路径较多时直接精简措辞或换用单引号 YAML。
3. **新登记的工具/栏目先落盘**：若文章引用了 `tools` / `category`，提交时务必连同 `tools.json` / `categories.json` 一起提交，否则 CI 会报"未登记"。
4. **日期一致性**：`verifiedAt` 与 `publishedAt` 一般保持一致（实测当天发布）；回填日期按任务要求填写，不要出现 `verifiedAt` 晚于 `publishedAt` 等矛盾组合。

## 提交与 CI

- 小步提交，使用 `chore/feat/docs/ci` 等 conventional 前缀，内容文章用 `feat(content)`。
- 在仓库根目录 `git add` 时注意检查 `git status`，确认没有漏掉引用到的 `tools.json` / `categories.json` 或新增文件。
- push 到 `main` 或 PR 会触发 GitHub Actions 执行 `pnpm build`（即内容校验），**本地构建红了不要推**。

## 更新本文件

如果调整了构建方式、目录职责、路由方案或内容字段规则，请同步更新本文件、`README.md` 与 `IMPLEMENTATION.md`（如有涉及），保持文档与实际行为一致。
