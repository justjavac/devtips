import { layout } from '../layout.js';

export function aboutPage(site, assets) {
  const body = `
<header class="listing-header">
  <h1 class="listing-title">关于 DevTips</h1>
</header>
<div class="prose">${site.about.html}</div>`;
  return layout({
    title: '关于',
    description: 'DevTips 站点定位、内容验证标准与纠错反馈方式。',
    path: '/about/',
    body,
    assets,
    site,
  });
}

export function privacyPage(site, assets) {
  const body = `
<header class="listing-header">
  <h1 class="listing-title">隐私政策</h1>
</header>
<div class="prose">${site.privacy.html}</div>`;
  return layout({
    title: '隐私政策',
    description: 'DevTips 隐私政策：说明网站日志、Cookie 使用及 Google 广告相关的数据收集与退出方式。',
    path: '/privacy/',
    body,
    assets,
    site,
  });
}

export function contactPage(site, assets) {
  const body = `
<header class="listing-header">
  <h1 class="listing-title">联系我们</h1>
</header>
<div class="prose">${site.contact.html}</div>`;
  return layout({
    title: '联系我们',
    description: '联系 DevTips 维护者：内容纠错、失效反馈、版权与商务合作渠道。',
    path: '/contact/',
    body,
    assets,
    site,
  });
}

export function notFoundPage(site, assets) {
  const body = `
<div class="notfound">
  <div class="notfound-code">404</div>
  <p>你访问的页面不存在或已下线整理。可以回到首页浏览精选技巧，或按栏目、工具、标签索引查找内容。</p>
  <p class="listing-desc"><a href="/categories/">浏览栏目</a> · <a href="/about/">了解本站</a></p>
  <a class="btn" data-variant="primary" href="/">回到首页</a>
</div>`;
  return layout({ title: '页面不存在', path: '/404.html', body, assets, site, robots: 'noindex, follow', allowAds: false });
}
