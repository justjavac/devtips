export function pageHref(basePath, page) {
  return page === 1 ? `${basePath}/` : `${basePath}/page/${page}/`;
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

export function pagination(current, totalPages, basePath = '') {
  if (totalPages <= 1) return '';

  const prev =
    current > 1
      ? `<a class="btn" data-variant="outline" data-size="sm" href="${pageHref(basePath, current - 1)}" rel="prev">← 上一页</a>`
      : `<span class="btn" data-variant="outline" data-size="sm" aria-disabled="true">← 上一页</span>`;
  const next =
    current < totalPages
      ? `<a class="btn" data-variant="outline" data-size="sm" href="${pageHref(basePath, current + 1)}" rel="next">下一页 →</a>`
      : `<span class="btn" data-variant="outline" data-size="sm" aria-disabled="true">下一页 →</span>`;

  const numbers = pageNumbers(current, totalPages)
    .map((p) =>
      p === null
        ? '<span class="pagination-ellipsis">…</span>'
        : p === current
          ? `<span class="btn pagination-current" data-variant="default" data-size="sm" aria-current="page">${p}</span>`
          : `<a class="btn" data-variant="outline" data-size="sm" href="${pageHref(basePath, p)}" aria-label="第 ${p} 页">${p}</a>`,
    )
    .join('');

  return `<nav class="pagination" aria-label="分页">
    <div class="pagination-bar">${prev}${numbers}${next}</div>
    <p class="pagination-status">第 ${current} / ${totalPages} 页</p>
  </nav>`;
}
