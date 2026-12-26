import { SITE } from '../site.js';
import { escapeAttr, escapeHtml, tipUrl } from '../utils.js';
import { icons } from '../icons.js';
import { layout } from '../layout.js';
import { tipCard } from '../components/tip-card.js';
import { categoryBadge, toolBadge, verifiedBadge } from '../components/badges.js';
import { getShikiPaletteCss } from '../../../scripts/lib/markdown.mjs';

function decodeEntities(text) {
  return String(text ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function buildTocHtml(html) {
  const items = [];
  const re = /<h2\s+id="([^"]+)"[^>]*>([\s\S]*?)<\/h2>/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const label = decodeEntities(m[2].replace(/<[^>]+>/g, '')).trim();
    if (label) items.push({ id: decodeEntities(m[1]), label });
  }
  if (items.length < 4) return '';
  const links = items
    .map((item, i) => {
      const n = String(i + 1).padStart(2, '0');
      return `<li class="tip-toc-item"><a class="tip-toc-link" href="#${escapeAttr(item.id)}"><span class="tip-toc-num">${n}</span><span>${escapeHtml(item.label)}</span></a></li>`;
    })
    .join('');
  return `<details class="tip-toc" open>
    <summary class="tip-toc-summary"><span>本文目录</span><span class="tip-toc-count">${items.length} 个小节</span></summary>
    <ol class="tip-toc-list">${links}</ol>
  </details>`;
}

export function tipPage(site, assets, tip) {
  const category = site.categoriesBySlug[tip.category];
  const tools = tip.tools.map((slug) => site.toolsBySlug[slug]).filter(Boolean);
  const categoryPublic = site.publicCategories.some((c) => c.slug === category.slug);

  const deprecatedBanner = tip.deprecated
    ? `<div class="alert-deprecated" role="alert">
    ${icons.alert()}
    <div><strong>已于 ${escapeHtml(tip.deprecated.atVersion)} 版本失效。</strong>${tip.deprecated.note ? ` ${escapeHtml(tip.deprecated.note)}` : ''} 本页面保留存档，内容不再更新。</div>
  </div>`
    : '';

  const toolBadges = tools.map((tool) => toolBadge(tool, site)).join('');
  const dateLine =
    (tip.publishedAt === tip.verifiedAt
      ? `实测与校订日期：${escapeHtml(tip.verifiedAt)}`
      : `发布 ${escapeHtml(tip.publishedAt)} · 最近实测 ${escapeHtml(tip.verifiedAt)}`) +
    (tip.updatedAt ? ` · 内容更新 ${escapeHtml(tip.updatedAt)}` : '');

  const feedbackUrl = `${SITE.issuesUrl.replace(/\/$/, '')}/new?title=${encodeURIComponent(`失效反馈：${tip.title}`)}&body=${encodeURIComponent(`技巧链接：${SITE.url}${tipUrl(tip.slug)}\n实测版本：${tip.toolVersion}\n\n问题描述：\n`)}`;

  const related = (tip.related ?? []).map((slug) => site.tipsBySlug[slug]).filter(Boolean);
  const relatedSection = related.length
    ? `<section class="mt-12" aria-label="相关技巧">
    <div class="section-head">
      <h2 class="section-title">相关技巧</h2>
      <span class="section-meta">${related.length}</span>
    </div>
    <div class="tip-list">${related.map((item) => tipCard(item, site)).join('')}</div>
  </section>`
    : '';

  const older = tip.olderSlug ? site.tipsBySlug[tip.olderSlug] : null;
  const newer = tip.newerSlug ? site.tipsBySlug[tip.newerSlug] : null;
  const pager = `<nav class="tip-pager" aria-label="上一篇 / 下一篇">
  ${older ? `<a class="pager-link" href="${tipUrl(older.slug)}"><span class="pager-label">← 上一篇</span><span class="pager-title">${escapeHtml(older.title)}</span></a>` : '<span></span>'}
  ${newer ? `<a class="pager-link pager-next" href="${tipUrl(newer.slug)}"><span class="pager-label">下一篇 →</span><span class="pager-title">${escapeHtml(newer.title)}</span></a>` : '<span></span>'}
</nav>`;

  const tagLinks = tip.tags
    .filter((tag) => site.byTag.has(tag))
    .map(
      (tag) =>
        `<a class="badge tool-badge" href="/tags/${encodeURIComponent(tag)}/">${escapeHtml(tag)}</a>`,
    )
    .join('');
  const tagRow = tagLinks ? `<div class="mt-4">${tagLinks}</div>` : '';

  const body = `
<article>
  <nav class="breadcrumb" aria-label="面包屑">
    <ol>
      <li>${categoryPublic ? `<a href="/categories/${escapeAttr(category.slug)}/">${escapeHtml(category.name)}</a>` : `<span>${escapeHtml(category.name)}</span>`}</li>
      <li aria-hidden="true">${icons.chevronRight()}</li>
      <li aria-current="page"><span>${escapeHtml(tip.title)}</span></li>
    </ol>
  </nav>
  <header class="tip-header">
    <h1 class="tip-title">${escapeHtml(tip.title)}</h1>
    <div class="tip-meta">
      <span>验证环境：${escapeHtml(tip.toolVersion)}</span>
      ${verifiedBadge(tip)}
      ${toolBadges}
      ${categoryBadge(category, site)}
      ${tip.difficulty ? `<span class="badge tool-badge">${escapeHtml(tip.difficulty)}</span>` : ''}
      <span class="tip-meta-actions">
        <button type="button" class="btn" data-variant="outline" data-size="sm" data-copy-markdown="${tipUrl(tip.slug)}index.md">${icons.copy()} 复制 Markdown</button>
      </span>
    </div>
    ${tagRow}
  </header>
  ${deprecatedBanner}
  <div class="summary-box">
    <strong>核心结论</strong>
    <p>${escapeHtml(tip.summary)}</p>
  </div>
  ${buildTocHtml(tip.html)}
  <div class="prose">${tip.html}</div>
  <footer class="tip-meta mt-8">
    <span>本机实测整理 · ${dateLine}</span>
    <span class="tip-meta-actions"><a class="btn" data-variant="ghost" data-size="sm" href="${escapeAttr(feedbackUrl)}" target="_blank" rel="noopener">失效或勘误反馈</a></span>
  </footer>
</article>
${relatedSection}
${pager}`;

  const techArticle = {
    '@type': 'TechArticle',
    headline: tip.title,
    description: tip.summary,
    datePublished: tip.publishedAt,
    dateModified: tip.updatedAt ?? tip.verifiedAt,
    articleSection: category.name,
    inLanguage: 'zh-CN',
    author: {
      '@type': 'Person',
      name: SITE.authorName,
      url: 'https://github.com/justjavac',
    },
    publisher: { '@type': 'Organization', name: SITE.name, url: SITE.url },
    mainEntityOfPage: `${SITE.url}${tipUrl(tip.slug)}`,
  };
  const firstImg = (tip.html || '').match(/<img[^>]+src="(\/[^"]+)"/);
  if (firstImg) techArticle.image = `${SITE.url}${firstImg[1]}`;

  const breadcrumbItems = [{ '@type': 'ListItem', position: 1, name: '首页', item: `${SITE.url}/` }];
  if (categoryPublic) {
    breadcrumbItems.push({
      '@type': 'ListItem',
      position: breadcrumbItems.length + 1,
      name: category.name,
      item: `${SITE.url}/categories/${category.slug}/`,
    });
  }
  breadcrumbItems.push({
    '@type': 'ListItem',
    position: breadcrumbItems.length + 1,
    name: tip.title,
    item: `${SITE.url}${tipUrl(tip.slug)}`,
  });

  const jsonLd = {
    '@context': 'https://schema.org',
    '@graph': [
      techArticle,
      {
        '@type': 'BreadcrumbList',
        itemListElement: breadcrumbItems,
      },
    ],
  };

  return layout({
    title: tip.title,
    description: tip.summary,
    path: tipUrl(tip.slug),
    body,
    assets,
    jsonLd,
    ogType: 'article',
    ogImage: firstImg ? `${SITE.url}${firstImg[1]}` : undefined,
    site,
    extraHead: tip.html.includes('class="shiki') ? `<style>${getShikiPaletteCss()}</style>` : '',
  });
}
