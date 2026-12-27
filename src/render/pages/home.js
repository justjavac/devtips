import { SITE } from '../site.js';
import { escapeAttr, escapeHtml } from '../utils.js';
import { layout } from '../layout.js';
import { icons } from '../icons.js';
import { tipCard } from '../components/tip-card.js';
import { dirList } from '../components/dir-list.js';
import { pageHref, pagination } from '../components/pagination.js';

const TOPIC_GUIDES = [
  {
    category: 'python-dev',
    title: 'Python 标准库实战精选',
    intro:
      '正则匹配入口与分组歧义、Counter 负值运算与 defaultdict 插入副作用、Path.walk 剪枝细节、json 的 NaN 与大整数精度坑——每条都在 Python 3.13 实机跑过，附完整边界对照。',
    slugs: ['python-re-regex-practice', 'python-collections-pitfalls', 'python-pathlib-path-walk-pruning', 'python-json-gotchas'],
  },
  {
    category: 'powershell-automation',
    title: 'PowerShell 自动化避坑实录',
    intro:
      'PowerShell 5.1 和 7.x 的行为差异、try/catch 抓不到的「非终止错误」、ConvertTo-Json 悄悄把嵌套对象截成字符串、空值与管道绑定陷阱——都附上真实报错与处理模板。',
    slugs: ['ps-convert-json', 'ps-error-handling', 'ps-null-empty', 'ps-splatting'],
  },
  {
    category: 'nodejs-dev',
    title: 'Node.js 内置模块与运行时',
    intro:
      '想用 Node 自带的测试运行器跑测试而不装几百 MB 依赖、用原生参数加载 .env 环境变量、内置 SQLite 与 util 转换工具——这里收录不装第三方包就能落地的做法。',
    slugs: ['node-test', 'node-env', 'node-sqlite-database-sync', 'node-util-promisify'],
  },
  {
    category: 'git-github',
    title: 'Git 日常救场与历史整理',
    intro:
      '提交写错说明、漏加文件、reset 回退误删了工作成果、切分支时被半成品改动卡住——这些都是 Git 日常使用里最容易慌神的时刻。下面几篇在临时仓库里完整演示了操作前后的状态变化，帮你理解 Git 指针到底动了哪里，而不是死记参数。',
    slugs: ['git-amend', 'git-reflog', 'git-stash-include-untracked', 'git-reset-modes'],
  },
  {
    category: 'terminal-shell',
    title: 'Windows 终端、CMD 与 WSL 避坑',
    intro:
      '批处理 errorlevel 阈值判断、robocopy 位掩码退出码、WSL 执行单条命令与 /mnt 跨磁盘读写慢、PATH 与环境变量排查——Windows 日常终端高频坑集中看。',
    slugs: ['cmd-errorlevel', 'cmd-robocopy-exit-bitmask', 'wsl-exec-single-command', 'wsl-file-access-speed-tips'],
  },
  {
    category: 'network-security',
    title: '网络连通性诊断与安全连接',
    intro:
      '网站 ping 得通但端口连不上、端口被占用不知道是哪个进程、域名还没切 DNS 想先验证新服务器、HTTPS 证书快到期排查——只读诊断命令在 Windows 终端直接定位环节。',
    slugs: ['test-netconnection', 'netstat-find-port', 'curl-resolve-host', 'ssl-cert-expiry-check'],
  },
];

export function homePage(site, assets, pageSize, page = 1) {
  const { tips, publicCategories: categories, publicTools: tools } = site;
  const totalPages = Math.max(1, Math.ceil(tips.length / pageSize));
  const safePage = Math.min(Math.max(1, page), totalPages);
  const pageItems = tips.slice((safePage - 1) * pageSize, safePage * pageSize);

  const categoryRows = dirList(
    categories.map((category) => ({
      href: `/categories/${category.slug}/`,
      name: category.name,
      desc: category.desc,
      meta: `${site.byCategory.get(category.slug)?.length ?? 0} 篇`,
    })),
  );

  const toolCloud = tools
    .map((tool) => ({ tool, count: site.byTool.get(tool.slug)?.length ?? 0 }))
    .filter(({ count }) => count > 0)
    .map(
      ({ tool, count }) =>
        `<a class="badge tool-badge" href="/tools/${escapeAttr(tool.slug)}/">${escapeHtml(tool.name)} <span class="tool-count">${count}</span></a>`,
    )
    .join('');

  const guideSections = TOPIC_GUIDES.map((guide) => {
    const category = site.publicCategories.find((c) => c.slug === guide.category);
    if (!category) return '';
    const items = guide.slugs
      .map((slug) => site.tipsBySlug[slug])
      .filter(Boolean)
      .map((tip) => ({
        href: `/tips/${tip.slug}/`,
        name: tip.title,
        desc: tip.summary,
        meta: category.name,
      }));
    if (items.length === 0) return '';
    const count = site.byCategory.get(category.slug)?.length ?? 0;
    return `<section class="mt-10" aria-label="${escapeAttr(guide.title)}">
    <div class="section-head">
      <h2 class="section-title">${escapeHtml(guide.title)}</h2>
      <span class="section-meta"><a href="/categories/${escapeAttr(category.slug)}/">进入栏目（${count} 篇）→</a></span>
    </div>
    <p class="listing-desc">${escapeHtml(guide.intro)}</p>
    ${dirList(items)}
  </section>`;
  }).join('\n');

  const path = pageHref('', safePage);

  const intro =
    safePage === 1
      ? `<section class="home-intro" aria-label="站点介绍">
    <h1 class="home-tagline">${escapeHtml(SITE.tagline)}</h1>
    <p class="home-lead">${escapeHtml(SITE.description)}</p>
    <button type="button" class="home-search" data-search-open aria-label="打开搜索">
      <span class="home-search-icon">${icons.search()}</span>
      <span class="home-search-placeholder">搜索技巧、工具、标签…</span>
      <kbd class="kbd">Ctrl K</kbd>
    </button>
  </section>
  <section aria-label="主题精选导览">
    <p class="listing-desc">以下按使用场景整理了 ${TOPIC_GUIDES.length} 组精选技巧，每组由维护者挑选并附上选题背景，方便按需深入阅读。</p>
    ${guideSections}
  </section>`
      : '';

  const sectionTitle =
    safePage === 1
      ? `<h2 class="section-title">全部精选</h2>`
      : `<h1 class="section-title">全部精选（第 ${safePage} 页）</h1>`;

  const body = `
${intro}
<section class="mt-12" aria-label="全部公开精选">
  <div class="section-head">
    ${sectionTitle}
    <span class="section-meta">共 ${tips.length} 篇${totalPages > 1 ? ` · 第 ${safePage}/${totalPages} 页` : ''}</span>
  </div>
  <div class="tip-list">
    ${pageItems.map((tip) => tipCard(tip, site)).join('\n    ')}
  </div>
  ${pagination(safePage, totalPages, '')}
</section>
<section class="mt-12" aria-label="栏目">
  <div class="section-head">
    <h2 class="section-title">栏目</h2>
    <span class="section-meta">${categories.length} 个</span>
  </div>
  ${categoryRows}
</section>
<section class="mt-12" aria-label="按工具浏览">
  <div class="section-head">
    <h2 class="section-title">按工具浏览</h2>
    <span class="section-meta">${tools.length} 个</span>
  </div>
  <div class="tool-cloud">${toolCloud}</div>
</section>
<section class="mt-12" aria-label="按标签浏览">
  <div class="section-head">
    <h2 class="section-title">按标签浏览</h2>
    <span class="section-meta"><a href="/tags/">全部标签 →</a></span>
  </div>
  <div class="tool-cloud">${[...site.byTag.entries()]
    .sort((a, b) => b[1].length - a[1].length)
    .map(
      ([tag, items]) =>
        `<a class="badge tool-badge" href="/tags/${encodeURIComponent(tag)}/">${escapeHtml(tag)} <span class="tool-count">${items.length}</span></a>`,
    )
    .join('')}</div>
</section>`;

  const jsonLd =
    safePage === 1
      ? {
          '@context': 'https://schema.org',
          '@graph': [
            {
              '@type': 'WebSite',
              name: SITE.name,
              url: `${SITE.url}/`,
              description: SITE.description,
              inLanguage: 'zh-CN',
              publisher: { '@id': `${SITE.url}/#organization` },
            },
            {
              '@type': 'Organization',
              '@id': `${SITE.url}/#organization`,
              name: SITE.name,
              url: `${SITE.url}/`,
              description: SITE.description,
              sameAs: ['https://github.com/justjavac'],
            },
          ],
        }
      : undefined;

  return layout({
    title: safePage === 1 ? SITE.tagline : `全部精选（第 ${safePage} 页）`,
    path,
    body,
    assets,
    prevUrl: safePage > 1 ? pageHref('', safePage - 1) : undefined,
    nextUrl: safePage < totalPages ? pageHref('', safePage + 1) : undefined,
    site,
    jsonLd,
  });
}
