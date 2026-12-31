const env = typeof process !== 'undefined' ? process.env ?? {} : {};

function normalizeAdsenseClient(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return '';
  if (/^ca-pub-\d{10,20}$/.test(value)) return value;
  if (/^pub-\d{10,20}$/.test(value)) return `ca-${value}`;
  if (/^\d{10,20}$/.test(value)) return `ca-pub-${value}`;
  return '';
}

const adsenseClient = normalizeAdsenseClient(
  env.ADSENSE_CLIENT || env.ADSENSE_PUB_ID || 'ca-pub-5061364613986259',
);

export const ADSENSE_CLIENT = adsenseClient;
export const ADSENSE_PUB_ID = adsenseClient ? adsenseClient.replace(/^ca-/, '') : '';

export const SITE = {
  name: 'DevTips',
  url: 'https://devtips.cn',
  tagline: '写给开发者的实战技巧手册',
  description:
    '聚焦 Git、终端命令、开发环境、网络诊断与 AI 工程（Claude Code、MCP、LLM API、上下文工程）的实战技巧：附可复制的操作步骤、本机实测输出与适用边界说明。',
  github: 'https://github.com/justjavac/devtips',
  icpNumber: '冀ICP备14015464号-8',
  icpUrl: 'https://beian.miit.gov.cn/',
  issuesUrl: 'https://github.com/justjavac/devtips/issues',
  authorName: '迷渡（justjavac）',
  authorHandle: 'justjavac',
  contactEmail: 'justjavac@gmail.com',
  nav: [
    { label: '最新', href: '/' },
    { label: '栏目', href: '/categories/' },
    { label: '工具', href: '/tools/' },
  ],
};
