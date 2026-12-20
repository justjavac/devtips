import { escapeAttr, escapeHtml, shortDate } from '../utils.js';
import { icons } from '../icons.js';
import { MIN_TOOL_TIPS, MIN_CATEGORY_TIPS } from '../policy.js';

export function toolBadge(tool, site) {
  const count = site ? (site.byTool.get(tool.slug)?.length ?? 0) : MIN_TOOL_TIPS;
  if (count < MIN_TOOL_TIPS) return `<span class="badge tool-badge">${escapeHtml(tool.name)}</span>`;
  return `<a class="badge tool-badge" href="/tools/${escapeAttr(tool.slug)}/">${escapeHtml(tool.name)}</a>`;
}

export function categoryBadge(category, site) {
  const count = site ? (site.byCategory.get(category.slug)?.length ?? 0) : MIN_CATEGORY_TIPS;
  if (count < MIN_CATEGORY_TIPS) return `<span class="badge tool-badge">${escapeHtml(category.name)}</span>`;
  return `<a class="badge tool-badge" href="/categories/${escapeAttr(category.slug)}/">${escapeHtml(category.name)}</a>`;
}

export function verifiedBadge(tip) {
  return `<span class="badge badge-verified" title="本机验证环境：${escapeAttr(tip.toolVersion)}（${escapeAttr(tip.verifiedAt)}）">${icons.check('badge-icon')}本机实测 ${shortDate(tip.verifiedAt)}</span>`;
}

export function versionBadge(tip) {
  return `<span class="badge tool-badge">${escapeHtml(tip.toolVersion)}</span>`;
}
