import { escapeAttr, escapeHtml } from '../utils.js';
import { layout } from '../layout.js';
import { tipCard } from '../components/tip-card.js';
import { dirList } from '../components/dir-list.js';
import { pageHref, pagination } from '../components/pagination.js';

function tipList(tips, site) {
  if (tips.length === 0) {
    return '<p class="listing-desc">这个主题下还没有收录内容。</p>';
  }
  return `<div class="tip-list">${tips.map((tip) => tipCard(tip, site)).join('\n')}</div>`;
}

function slicePage(tips, page, pageSize) {
  const totalPages = Math.max(1, Math.ceil(tips.length / pageSize));
  const safePage = Math.min(Math.max(1, page), totalPages);
  return {
    safePage,
    totalPages,
    pageItems: tips.slice((safePage - 1) * pageSize, safePage * pageSize),
  };
}

export function listingPage(site, assets, { title, description, path, introHtml, tips, page = 1, pageSize = 10 }) {
  const basePath = path.replace(/\/$/, '');
  const { safePage, totalPages, pageItems } = slicePage(tips, page, pageSize);
  const body = `
<header class="listing-header">
  <div class="section-head">
    <h1 class="listing-title">${escapeHtml(title)}</h1>
    <span class="section-meta">${tips.length} 篇${totalPages > 1 ? ` · 第 ${safePage}/${totalPages} 页` : ''}</span>
  </div>
  ${introHtml ?? `<p class="listing-desc">${escapeHtml(description)}</p>`}
</header>
${tipList(pageItems, site)}
${pagination(safePage, totalPages, basePath)}`;
  return layout({
    title: safePage > 1 ? `${title}（第 ${safePage} 页）` : title,
    description,
    path: pageHref(basePath, safePage),
    body,
    assets,
    prevUrl: safePage > 1 ? pageHref(basePath, safePage - 1) : undefined,
    nextUrl: safePage < totalPages ? pageHref(basePath, safePage + 1) : undefined,
    site,
  });
}

export function categoriesIndexPage(site, assets) {
  const list = site.publicCategories;
  const rows = dirList(
    list.map((category) => ({
      href: `/categories/${category.slug}/`,
      name: category.name,
      desc: category.desc,
      meta: `${site.byCategory.get(category.slug)?.length ?? 0} 篇`,
    })),
  );
  const body = `
<header class="listing-header">
  <div class="section-head">
    <h1 class="listing-title">栏目</h1>
    <span class="section-meta">${list.length} 个栏目</span>
  </div>
  <p class="listing-desc">按技术领域浏览精选实战技巧。每个栏目只收录达到发布标准、经过验证整理的文章。</p>
</header>
${rows}`;
  return layout({
    title: '栏目',
    description: `DevTips 内容栏目：${list.map((c) => c.name).join('、')}。`,
    path: '/categories/',
    body,
    assets,
    site,
  });
}

export function toolsIndexPage(site, assets) {
  const list = site.publicTools;
  const rows = dirList(
    list.map((tool) => ({
      href: `/tools/${tool.slug}/`,
      name: tool.name,
      desc: tool.desc,
      meta: `${site.byTool.get(tool.slug)?.length ?? 0} 篇`,
    })),
  );
  const body = `
<header class="listing-header">
  <div class="section-head">
    <h1 class="listing-title">工具</h1>
    <span class="section-meta">${list.length} 个工具档案</span>
  </div>
  <p class="listing-desc">按常用工具浏览相关技巧。每个工具档案附官网、定价、国内可用性与本站实测技巧列表。</p>
</header>
${rows}`;
  return layout({
    title: '工具',
    description: `按开发工具浏览实测技巧：${list.slice(0, 6).map((t) => t.name).join('、')}等。`,
    path: '/tools/',
    body,
    assets,
    site,
  });
}

export function toolPage(site, assets, tool, page = 1, pageSize = 10) {
  const tips = site.byTool.get(tool.slug) ?? [];
  const basePath = `/tools/${tool.slug}`;
  const { safePage, totalPages, pageItems } = slicePage(tips, page, pageSize);
  const profile = `
<div class="tool-profile">
  <dl class="tool-profile-grid">
    <div><dt>官网</dt><dd><a href="${escapeAttr(tool.url)}" target="_blank" rel="noopener">${escapeHtml(tool.url.replace(/^https?:\/\//, ''))}</a></dd></div>
    <div><dt>定价</dt><dd>${escapeHtml(tool.pricing)}</dd></div>
    <div><dt>国内可用性</dt><dd>${escapeHtml(tool.availability)}</dd></div>
  </dl>
</div>`;
  const body = `
<header class="listing-header">
  <div class="section-head">
    <h1 class="listing-title">${escapeHtml(tool.name)}</h1>
    <span class="section-meta">${tips.length} 篇${totalPages > 1 ? ` · 第 ${safePage}/${totalPages} 页` : ''}</span>
  </div>
  <p class="listing-desc">${escapeHtml(tool.desc)}。下方收录了本站围绕 ${escapeHtml(tool.name)} 实测整理的相关技巧与排坑说明。</p>
</header>
${profile}
<div class="mt-8">${tipList(pageItems, site)}
${pagination(safePage, totalPages, basePath)}</div>`;
  return layout({
    title: safePage > 1 ? `${tool.name} 使用技巧（第 ${safePage} 页）` : `${tool.name} 使用技巧`,
    description: `${tool.name} 实战技巧合集：${tool.desc}`,
    path: pageHref(basePath, safePage),
    body,
    assets,
    prevUrl: safePage > 1 ? pageHref(basePath, safePage - 1) : undefined,
    nextUrl: safePage < totalPages ? pageHref(basePath, safePage + 1) : undefined,
    site,
  });
}

export function tagsIndexPage(site, assets) {
  const items = [...site.byTag.entries()]
    .sort((a, b) => b[1].length - a[1].length)
    .map(([tag, tips]) => `<a class="badge tool-badge" href="/tags/${encodeURIComponent(tag)}/">${escapeHtml(tag)} <span class="tool-count">${tips.length}</span></a>`)
    .join('\n');
  const body = `
<header class="listing-header">
  <div class="section-head">
    <h1 class="listing-title">标签</h1>
    <span class="section-meta">${site.byTag.size} 个主题标签</span>
  </div>
  <p class="listing-desc">按主题标签横向查找相关技巧，同一标签下汇集多篇相关实操记录。</p>
</header>
<div class="tool-cloud">${items || '<p class="listing-desc">暂无标签。</p>'}</div>`;
  return layout({ title: '标签', description: 'DevTips 技巧主题标签索引。', path: '/tags/', body, assets, site });
}
