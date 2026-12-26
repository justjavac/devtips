import { homePage } from './pages/home.js';
import { tipPage } from './pages/tip.js';
import {
  categoriesIndexPage,
  listingPage,
  tagsIndexPage,
  toolPage,
  toolsIndexPage,
} from './pages/listing.js';
import { issuePage, issuesIndexPage } from './pages/issues.js';
import { aboutPage, privacyPage, contactPage, notFoundPage } from './pages/about.js';
import { tipUrl } from './utils.js';
import { ADSENSE_PUB_ID } from './site.js';
import { buildFeed, buildLlmsTxt, buildSearchIndex, buildSitemap } from '../../scripts/lib/seo.mjs';

export const PAGE_SIZE = 10;

export function buildRoutes(site, assets) {
  const routes = [];
  const push = (path, body, type = 'html', lastmod) => routes.push({ path, body, type, lastmod });

  const latestTipDate = site.tips[0]?.publishedAt ?? '2026-01-01';

  push('/', homePage(site, assets, PAGE_SIZE), 'html', latestTipDate);

  for (const tip of site.tips) {
    push(
      tipUrl(tip.slug),
      tipPage(site, assets, tip),
      'html',
      tip.updatedAt ?? tip.verifiedAt ?? tip.publishedAt,
    );
    push(`${tipUrl(tip.slug)}index.md`, tip.raw, 'md');
  }

  push('/categories/', categoriesIndexPage(site, assets), 'html', latestTipDate);
  for (const category of site.publicCategories) {
    const tips = site.byCategory.get(category.slug) ?? [];
    pushPaginated(`/categories/${category.slug}`, tips, (page) =>
      listingPage(site, assets, {
        title: category.name,
        description: category.desc,
        path: `/categories/${category.slug}/`,
        tips,
        page,
        pageSize: PAGE_SIZE,
      }),
    );
  }

  push('/tools/', toolsIndexPage(site, assets), 'html', latestTipDate);
  for (const tool of site.publicTools) {
    pushPaginated(`/tools/${tool.slug}`, site.byTool.get(tool.slug) ?? [], (page) =>
      toolPage(site, assets, tool, page, PAGE_SIZE),
    );
  }

  push('/tags/', tagsIndexPage(site, assets), 'html', latestTipDate);
  for (const [tag, tips] of site.byTag) {
    const encoded = encodeURIComponent(tag);
    pushPaginated(`/tags/${encoded}`, tips, (page) =>
      listingPage(site, assets, {
        title: `标签：${tag}`,
        description: `标签「${tag}」下的技巧合集。`,
        path: `/tags/${encoded}/`,
        tips,
        page,
        pageSize: PAGE_SIZE,
      }),
    );
  }

  if (site.issues.length > 0) {
    push('/issues/', issuesIndexPage(site, assets), 'html', site.issues[0].publishedAt);
    for (const issue of site.issues) {
      push(`/issues/${issue.month}/`, issuePage(site, assets, issue), 'html', issue.publishedAt);
    }
  }

  push('/about/', aboutPage(site, assets), 'html', latestTipDate);
  push('/privacy/', privacyPage(site, assets), 'html', latestTipDate);
  push('/contact/', contactPage(site, assets), 'html', latestTipDate);
  push('/404.html', notFoundPage(site, assets));

  const totalPages = Math.ceil(site.tips.length / PAGE_SIZE);
  for (let page = 2; page <= totalPages; page += 1) {
    push(
      `/page/${page}/`,
      homePage(site, assets, PAGE_SIZE, page),
      'html',
      site.tips[(page - 1) * PAGE_SIZE]?.publishedAt ?? latestTipDate,
    );
  }

  if (ADSENSE_PUB_ID) {
    push('/ads.txt', `google.com, ${ADSENSE_PUB_ID}, DIRECT, f08c47fec0942fa0\n`, 'txt');
  }

  push('/feed.xml', buildFeed(site), 'xml');
  push('/sitemap.xml', buildSitemap(routes), 'xml');
  push('/search-index.json', JSON.stringify(buildSearchIndex(site)), 'json');
  push('/llms.txt', buildLlmsTxt(site), 'txt');

  return routes;

  function pushPaginated(basePath, items, render) {
    const count = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
    for (let page = 1; page <= count; page += 1) {
      const firstTip = items[(page - 1) * PAGE_SIZE];
      push(
        page === 1 ? `${basePath}/` : `${basePath}/page/${page}/`,
        render(page),
        'html',
        firstTip?.publishedAt ?? latestTipDate,
      );
    }
  }
}

export function normalizePath(pathname) {
  let p = pathname;
  if (p.endsWith('/index.html')) p = p.slice(0, -'index.html'.length);
  if (p === '' || p === '/') return '/';
  const last = p.split('/').pop();
  if (last.includes('.')) return p;
  return p.endsWith('/') ? p : `${p}/`;
}

export function routeMap(routes) {
  const map = new Map();
  for (const route of routes) map.set(normalizePath(decodeURIComponent(route.path)), route);
  return map;
}

export async function writeRoutes(routes, outDir) {
  const fs = await import('node:fs');
  const path = await import('node:path');
  for (const route of routes) {
    const normalized = decodeURIComponent(normalizePath(route.path));
    const filePath = normalized.endsWith('/')
      ? path.join(outDir, normalized, 'index.html')
      : path.join(outDir, normalized);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, route.body);
  }
}
