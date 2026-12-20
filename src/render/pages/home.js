import { SITE } from '../site.js';
import { escapeAttr, escapeHtml } from '../utils.js';
import { layout } from '../layout.js';
import { icons } from '../icons.js';
import { tipCard } from '../components/tip-card.js';
import { dirList } from '../components/dir-list.js';

function pageHref(page) {
  return page === 1 ? '/' : `/page/${page}/`;
}

function pageNumbers(current, total) {
  const items = [];
  const start = Math.max(1, current - 2);
  const end = Math.min(total, current + 2);
  if (start > 1) items.push(1);
  if (start > 2) items.push(null);
  for (let p = start; p <= end; p += 1) items.push(p);
  if (end < total - 1) items.push(null);
  if (end < total) items.push(total);
  return items;
}

function pagination(current, totalPages) {
  if (totalPages <= 1) return '';

  const prev =
    current > 1
      ? `<a class="btn" data-variant="outline" data-size="sm" href="${pageHref(current - 1)}" rel="prev">← 上一页</a>`
      : `<span class="btn" data-variant="outline" data-size="sm" aria-disabled="true">← 上一页</span>`;
  const next =
    current < totalPages
      ? `<a class="btn" data-variant="outline" data-size="sm" href="${pageHref(current + 1)}" rel="next">下一页 →</a>`
      : `<span class="btn" data-variant="outline" data-size="sm" aria-disabled="true">下一页 →</span>`;

  const numbers = pageNumbers(current, totalPages)
    .map((p) =>
      p === null
        ? '<span class="pagination-ellipsis">…</span>'
        : p === current
          ? `<span class="btn pagination-current" data-variant="default" data-size="sm" aria-current="page">${p}</span>`
          : `<a class="btn" data-variant="outline" data-size="sm" href="${pageHref(p)}" aria-label="第 ${p} 页">${p}</a>`,
    )
    .join('');

  return `<nav class="pagination" aria-label="分页">
    <div class="pagination-bar">${prev}${numbers}${next}</div>
    <p class="pagination-status">第 ${current} / ${totalPages} 页</p>
  </nav>`;
}

export function homePage(site, assets, pageSize, page = 1) {
  const { tips, categories, tools } = site;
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

  const path = pageHref(safePage);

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
  </section>`
      : '';

  const sectionTitle =
    safePage === 1
      ? `<h2 class="section-title">最新</h2>`
      : `<h1 class="section-title">最新技巧（第 ${safePage} 页）</h1>`;

  const body = `
${intro}
<section aria-label="最新技巧">
  <div class="section-head">
    ${sectionTitle}
    <span class="section-meta">${tips.length} 条${totalPages > 1 ? ` · 第 ${safePage}/${totalPages} 页` : ''}</span>
  </div>
  <div class="tip-list">
    ${pageItems.map((tip) => tipCard(tip, site)).join('\n    ')}
  </div>
  ${pagination(safePage, totalPages)}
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
  </div>
  <div class="tool-cloud">${toolCloud}</div>
</section>`;

  return layout({
    title: safePage === 1 ? SITE.tagline : `最新技巧（第 ${safePage} 页）`,
    path,
    body,
    assets,
    prevUrl: safePage > 1 ? pageHref(safePage - 1) : undefined,
    nextUrl: safePage < totalPages ? pageHref(safePage + 1) : undefined,
  });
}
