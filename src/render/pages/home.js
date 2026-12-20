import { SITE } from '../site.js';
import { escapeAttr, escapeHtml } from '../utils.js';
import { layout } from '../layout.js';
import { icons } from '../icons.js';
import { tipCard } from '../components/tip-card.js';
import { dirList } from '../components/dir-list.js';
import { pageHref, pagination } from '../components/pagination.js';

const FEATURED_SLUGS = [
  'git-stash-include-untracked',
  'git-reflog',
  'ps-convert-json',
  'wsl-exec-single-command',
  'node-check-syntax',
  'curl-response-headers',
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

  const featuredRows = dirList(
    FEATURED_SLUGS.map((slug) => site.tipsBySlug[slug])
      .filter(Boolean)
      .map((tip) => ({
        href: `/tips/${tip.slug}/`,
        name: tip.title,
        desc: tip.summary,
        meta: tip.toolVersion,
      })),
  );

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
  <section class="mb-10" aria-label="推荐阅读">
    <div class="section-head">
      <h2 class="section-title">推荐阅读</h2>
      <span class="section-meta">编辑精选</span>
    </div>
    ${featuredRows}
  </section>`
      : '';

  const sectionTitle =
    safePage === 1
      ? `<h2 class="section-title">最新收录</h2>`
      : `<h1 class="section-title">最新技巧（第 ${safePage} 页）</h1>`;

  const body = `
${intro}
<section aria-label="最新收录">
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
</section>`;

  return layout({
    title: safePage === 1 ? SITE.tagline : `最新技巧（第 ${safePage} 页）`,
    path,
    body,
    assets,
    prevUrl: safePage > 1 ? pageHref('', safePage - 1) : undefined,
    nextUrl: safePage < totalPages ? pageHref('', safePage + 1) : undefined,
    site,
  });
}
