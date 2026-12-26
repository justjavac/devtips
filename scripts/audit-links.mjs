import fs from 'node:fs';
import path from 'node:path';
import { loadSite } from './lib/content.mjs';

const root = process.cwd();
const distDir = path.join(root, 'dist');

if (!fs.existsSync(path.join(distDir, 'index.html'))) {
  console.error('[audit] 未找到 dist/index.html，请先运行 pnpm build');
  process.exit(1);
}

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const allFiles = walk(distDir);
const htmlFiles = allFiles.filter((f) => f.endsWith('.html'));
const distTotalBytes = allFiles.reduce((sum, f) => sum + fs.statSync(f).size, 0);
const MAX_DIST_BYTES = 150_000_000;
const fileSet = new Set(allFiles.map((f) => path.relative(distDir, f).split(path.sep).join('/')));

function urlToFile(url) {
  const clean = url.split('#')[0].split('?')[0];
  let p = decodeURIComponent(clean);
  if (!p.startsWith('/')) return null;
  p = p.replace(/^\/+/, '');
  if (p === '') return 'index.html';
  if (p.endsWith('/')) return `${p}index.html`;
  const last = p.split('/').pop();
  if (!last.includes('.')) return `${p}/index.html`;
  return p;
}

const errors = [];
if (distTotalBytes > MAX_DIST_BYTES) {
  errors.push(`dist 总体积 ${(distTotalBytes / 1e6).toFixed(2)} MB 超过 150 MB 上限`);
}

const file404 = path.join(distDir, '404.html');
if (fs.existsSync(file404) && fs.readFileSync(file404, 'utf8').includes('adsbygoogle')) {
  errors.push('404.html 包含 AdSense 脚本（Google 政策不允许在 404 错误页展示广告）');
}

const forbiddenAdPhrases = ['欢迎点击广告', '点击广告，支持', '点击广告支持', '点广告支持我们'];
for (const file of htmlFiles) {
  const html = fs.readFileSync(file, 'utf8');
  for (const phrase of forbiddenAdPhrases) {
    if (html.includes(phrase)) {
      errors.push(`页面包含违反 AdSense 政策的诱导点击广告文案「${phrase}」: ${path.relative(distDir, file)}`);
    }
  }
}

const edgeoneConfigFile = path.join(root, 'edgeone.json');
if (fs.existsSync(edgeoneConfigFile)) {
  try {
    const eoConfig = JSON.parse(fs.readFileSync(edgeoneConfigFile, 'utf8'));
    const spaFallback = (eoConfig.rewrites ?? []).some(
      (r) => (r.destination === '/index.html' || r.dest === '/index.html'),
    );
    if (spaFallback) {
      errors.push('edgeone.json 包含指向 /index.html 的 rewrite，会让站点变回 SPA 回退（soft 404）');
    }
  } catch (e) {
    errors.push(`edgeone.json 不是合法 JSON: ${e.message}`);
  }
}

const idsByFile = new Map();
for (const file of htmlFiles) {
  const html = fs.readFileSync(file, 'utf8');
  const ids = new Set();
  for (const m of html.matchAll(/\bid="([^"]+)"/g)) ids.add(m[1]);
  idsByFile.set(path.relative(distDir, file).split(path.sep).join('/'), ids);
}

function safeDecodeFragment(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

for (const file of htmlFiles) {
  const relFile = path.relative(distDir, file).split(path.sep).join('/');
  const html = fs.readFileSync(file, 'utf8');
  for (const m of html.matchAll(/<a\b[^>]*\bhref="([^"]+)"/g)) {
    const href = m[1];
    if (
      href.startsWith('http://') ||
      href.startsWith('https://') ||
      href.startsWith('mailto:') ||
      href.startsWith('//')
    ) {
      continue;
    }
    if (href.startsWith('#')) {
      const frag = safeDecodeFragment(href.slice(1));
      if (frag && !idsByFile.get(relFile)?.has(frag)) {
        errors.push(`页内锚点死链: ${relFile} -> ${href}（页面内不存在 id="${frag}"）`);
      }
      continue;
    }
    const target = urlToFile(href);
    if (!target || !fileSet.has(target)) {
      errors.push(`内部死链: ${relFile} -> ${href}（期望文件 ${target}）`);
      continue;
    }
    const hashPos = href.indexOf('#');
    if (hashPos >= 0) {
      const frag = safeDecodeFragment(href.slice(hashPos + 1));
      if (frag && idsByFile.has(target) && !idsByFile.get(target).has(frag)) {
        errors.push(`跨页锚点死链: ${relFile} -> ${href}（${target} 内不存在 id="${frag}"）`);
      }
    }
  }
  for (const m of html.matchAll(/<img\b[^>]*\bsrc="([^"]+)"[^>]*>/g)) {
    const src = m[1];
    const tag = m[0];
    if (src.startsWith('/')) {
      if (!fileSet.has(src.replace(/^\/+/, ''))) {
        errors.push(`缺失本地图片: ${path.relative(distDir, file)} -> ${src}`);
      }
      if (!/\bwidth="\d+"/.test(tag) || !/\bheight="\d+"/.test(tag)) {
        errors.push(`图片缺少 width/height 属性（CLS 风险）: ${path.relative(distDir, file)} -> ${src}`);
      }
    }
  }
}

const sitemapFile = path.join(distDir, 'sitemap.xml');
if (!fs.existsSync(sitemapFile)) {
  errors.push('缺少 dist/sitemap.xml');
} else {
  const sitemap = fs.readFileSync(sitemapFile, 'utf8');
  const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].replace('https://devtips.cn', ''));
  const seen = new Set();
  for (const loc of locs) {
    if (seen.has(loc)) errors.push(`sitemap 重复 URL: ${loc}`);
    seen.add(loc);
    const target = urlToFile(loc);
    if (!target || !fileSet.has(target)) {
      errors.push(`sitemap 包含不存在的页面: ${loc}`);
    }
  }

  const non404Pages = htmlFiles
    .map((f) => path.relative(distDir, f).split(path.sep).join('/'))
    .filter((rel) => rel !== '404.html')
    .map((rel) => {
      if (rel.endsWith('/index.html')) return `/${rel.slice(0, -'index.html'.length)}`;
      if (rel === 'index.html') return '/';
      return `/${rel}`;
    })
    .filter((p) => p.endsWith('/'));

  for (const p of non404Pages) {
    if (!seen.has(encodeURI(p))) errors.push(`页面未写入 sitemap: ${p}`);
  }
}

const site = await loadSite(root);
const searchIndex = JSON.parse(fs.readFileSync(path.join(distDir, 'search-index.json'), 'utf8'));
if (searchIndex.length !== site.tips.length) {
  errors.push(`search-index 条数 (${searchIndex.length}) 与已发布文章数 (${site.tips.length}) 不一致`);
}

if (errors.length > 0) {
  console.error(`[audit] 发现 ${errors.length} 个问题：`);
  for (const e of errors.slice(0, 50)) console.error('  -', e);
  process.exit(1);
}

console.log(
  `[audit] 通过：${site.tips.length} 篇公开文章，全部内部链接有效，sitemap 与实际页面一一对应（${htmlFiles.length - 1} 个公开 HTML 页），dist 体积 ${(distTotalBytes / 1e6).toFixed(2)} MB（上限 150 MB）。`,
);
