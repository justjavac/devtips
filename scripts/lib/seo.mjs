import { SITE } from '../../src/render/site.js';
import { escapeXml, rfc822, tipUrl } from '../../src/render/utils.js';

export function buildFeed(site) {
  const items = site.tips
    .slice(0, 20)
    .map(
      (tip) => `    <item>
      <title>${escapeXml(tip.title)}</title>
      <link>${SITE.url}${tipUrl(tip.slug)}</link>
      <guid isPermaLink="true">${SITE.url}${tipUrl(tip.slug)}</guid>
      <pubDate>${rfc822(tip.publishedAt)}</pubDate>
      <description>${escapeXml(tip.summary)}</description>
      <category>${escapeXml(site.categoriesBySlug[tip.category].name)}</category>
    </item>`,
    )
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>${SITE.name}</title>
    <link>${SITE.url}</link>
    <description>${escapeXml(SITE.description)}</description>
    <language>zh-CN</language>
    <atom:link href="${SITE.url}/feed.xml" rel="self" type="application/rss+xml"/>
${items}
  </channel>
</rss>
`;
}

export function buildSitemap(routes) {
  const urls = routes
    .filter((r) => r.type === 'html' && r.path !== '/404.html')
    .map((r) => {
      const lastmod = r.lastmod ? `\n    <lastmod>${r.lastmod}</lastmod>` : '';
      return `  <url>\n    <loc>${SITE.url}${r.path}</loc>${lastmod}\n  </url>`;
    });
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.join('\n')}
</urlset>
`;
}

export function buildSearchIndex(site) {
  return site.tips.map((tip) => ({
    title: tip.title,
    slug: tip.slug,
    summary: tip.summary,
    tools: tip.tools.map((slug) => site.toolsBySlug[slug]?.name ?? slug),
    tags: tip.tags,
    category: tip.category,
    categoryName: site.categoriesBySlug[tip.category].name,
    verifiedAt: tip.verifiedAt,
    publishedAt: tip.publishedAt,
    updatedAt: tip.updatedAt ?? null,
  }));
}

export function buildLlmsTxt(site) {
  const lines = [
    `# ${SITE.name}`,
    '',
    `> ${SITE.description}`,
    '',
    '## 栏目',
    ...site.publicCategories.map((c) => `- [${c.name}](${SITE.url}/categories/${c.slug}/): ${c.desc}`),
    ...(site.issues.length > 0
      ? [
          '',
          '## 月刊',
          ...site.issues.map((issue) => `- [${issue.month}《${issue.title}》](${SITE.url}/issues/${issue.month}/)`),
        ]
      : []),
    '',
    '## 技巧（Markdown 版本）',
    ...site.tips.map((tip) => `- [${tip.title}](${SITE.url}${tipUrl(tip.slug)}index.md): ${tip.summary}`),
    '',
  ];
  return lines.join('\n');
}
