import MarkdownIt from 'markdown-it';
import Shiki from '@shikijs/markdown-it';
import { transformerMetaHighlight } from '@shikijs/transformers';
import { createCompactShikiTransformer, buildPaletteCss } from './shiki-compact.mjs';

let cachedPaletteCss = '';

export function getShikiPaletteCss() {
  return cachedPaletteCss;
}

const PALETTE_WARMUP_SAMPLES = [
  ['python', 'import asyncio\n@decorator(arg=1)\ndef func(x: int = 10) -> str:\n    """doc"""\n    return f"val={x}" # comment\nasync def run():\n    async with lock:\n        await asyncio.sleep(0.1)'],
  ['javascript', 'const x = async (a = 1) => { return `str${a}`; };\nclass Foo extends Bar { #priv = true; static m() { return null; } }\nexport default function* gen() { yield /re+/gi; } // comment'],
  ['typescript', 'interface User<T> { readonly id: T; name?: string }\ntype Union = "a" | "b" | number;\nenum Color { Red, Blue }\nconst v: Array<string> = new Array<string>();'],
  ['bash', 'set -euo pipefail\nfor f in *.txt; do\n  if [[ -f "$f" ]]; then echo "file: $f" | grep --color=auto foo; fi\ndone\n# comment\nVAR=${VAR:-default}'],
  ['powershell', 'function Get-Thing {\n  [CmdletBinding()] param([Parameter(Mandatory=$true)][string]$Name)\n  try { Get-ChildItem -Path $Name -Filter "*.txt" | Where-Object { $_.Length -gt 10 } } catch [System.Exception] { Write-Error $_ }\n}\n$x = @{ a = 1; b = $true }'],
  ['json', '{"name": "demo", "version": "1.0.0", "private": true, "count": 42, "items": [null, 3.14, false]}'],
  ['yaml', 'name: demo\nversion: 1.0\nenabled: true\nitems:\n  - name: first\n    value: 123 # comment'],
  ['ini', '[section]\nkey = value\nnumber = 42\nbool = true ; comment'],
  ['bat', '@echo off\nset "VAR=hello"\nif "%VAR%"=="hello" (echo yes) else (echo no)\nrem comment'],
  ['css', '.foo:hover { color: #ff0000; margin: 0 auto; content: "hi"; }\n@media (min-width: 600px) { :root { --x: 1; } }'],
  ['html', '<!doctype html>\n<!-- comment -->\n<div class="box" id="main"><script>const a = 1;</script><style>.a { color: red; }</style></div>'],
  ['sql', 'SELECT u.id, COUNT(o.id) AS total FROM users u LEFT JOIN orders o ON u.id = o.user_id WHERE u.active = TRUE GROUP BY u.id ORDER BY total DESC LIMIT 10;'],
  ['go', 'package main\nimport "fmt"\nfunc main() {\n\ts := map[string]int{"a": 1}\n\tfmt.Printf("%v\\n", s)\n}'],
  ['rust', 'fn main() {\n    let x: Option<i32> = Some(42);\n    match x { Some(v) => println!("{}", v), None => eprintln!("none"), }\n}'],
  ['java', 'public class Main { public static void main(String[] args) { System.out.println("hi"); } }'],
  ['c', '#include <stdio.h>\nint main(void) { printf("hi %d\\n", 42); return 0; }'],
  ['cpp', '#include <vector>\n#include <string>\nint main() { std::vector<std::string> v{"a"}; return v.size(); }'],
  ['toml', '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"'],
  ['diff', '--- a/file\n+++ b/file\n@@ -1,2 +1,2 @@\n-old line\n+new line'],
  ['markdown', '# Heading\n\nSome **bold** and *italic* and `code` and [link](https://example.com).\n\n- item 1\n- item 2'],
];

const CJK = '[\\u2e80-\\u2eff\\u2f00-\\u2fdf\\u3040-\\u309f\\u30a0-\\u30ff\\u3100-\\u312f\\u3200-\\u32ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff\\uff01-\\uff5e]';
const CJK_BEFORE_ASCII = new RegExp(`(${CJK})([A-Za-z0-9])`, 'g');
const ASCII_BEFORE_CJK = new RegExp(`([A-Za-z0-9])(${CJK})`, 'g');

function addCjkSpacing(text) {
  return text.replace(CJK_BEFORE_ASCII, '$1 $2').replace(ASCII_BEFORE_CJK, '$1 $2');
}

function escapeHtml(value) {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch],
  );
}

function slugifyHeading(text) {
  return text
    .trim()
    .toLowerCase()
    .replace(/[`~!@#$%^&*()+=[\]{}|\\:;"'<>,.?/！？，。、；：「」『』（）《》·—…￥]/g, '')
    .replace(/\s+/g, '-');
}

const copyIcon = `<svg class="icon-copy" xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>`;
const checkIcon = `<svg class="icon-check" xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>`;

export async function createMarkdownRenderer() {
  const md = MarkdownIt({ html: false, linkify: true });

  const palette = { map: new Map(), rules: [], sealed: false };
  const shikiPlugin = await Shiki({
    themes: { light: 'github-light', dark: 'github-dark' },
    defaultColor: false,
    transformers: [transformerMetaHighlight(), createCompactShikiTransformer(palette)],
  });
  md.use(shikiPlugin);

  for (const [lang, code] of PALETTE_WARMUP_SAMPLES) {
    try {
      md.render(`\`\`\`${lang}\n${code}\n\`\`\`\n`);
    } catch {
      // 预热语言未注册时跳过；正式渲染遇到未收录配色对时保留原始内联样式兜底
    }
  }
  palette.sealed = true;
  cachedPaletteCss = buildPaletteCss(palette);

  // 标题 id 锚点（同页去重）
  md.core.ruler.push('heading_ids', (state) => {
    const used = new Set();
    for (let i = 0; i < state.tokens.length; i += 1) {
      const token = state.tokens[i];
      if (token.type !== 'heading_open') continue;
      const inline = state.tokens[i + 1];
      if (inline?.type !== 'inline') continue;
      const base = slugifyHeading(inline.content) || 'section';
      let id = base;
      let n = 1;
      while (used.has(id)) {
        n += 1;
        id = `${base}-${n}`;
      }
      used.add(id);
      token.attrSet('id', id);
    }
  });

  // 外链新窗口打开
  const renderToken = (tokens, idx, options, env, self) => self.renderToken(tokens, idx, options);
  const defaultLinkOpen = md.renderer.rules.link_open ?? renderToken;
  md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
    const href = tokens[idx].attrGet('href') ?? '';
    if (/^https?:\/\//.test(href)) {
      tokens[idx].attrSet('target', '_blank');
      tokens[idx].attrSet('rel', 'noopener');
    }
    return defaultLinkOpen(tokens, idx, options, env, self);
  };

  // 中西文混排自动补空格（只作用于普通文本 token，不影响代码）
  const defaultText = md.renderer.rules.text ?? ((tokens, idx) => escapeHtml(tokens[idx].content));
  md.renderer.rules.text = (tokens, idx, options, env, self) =>
    addCjkSpacing(defaultText(tokens, idx, options, env, self));

  // 代码块外层包裹工具条（语言标注 + 复制按钮）
  const shikiFence = md.renderer.rules.fence;
  md.renderer.rules.fence = (tokens, idx, options, env, self) => {
    const info = tokens[idx].info.trim();
    const lang = (info.split(/[\s{]/)[0] || 'text').toLowerCase();
    const highlighted = shikiFence(tokens, idx, options, env, self);
    return `<div class="code-block" data-lang="${escapeHtml(lang)}"><div class="code-toolbar"><span class="code-lang">${escapeHtml(lang)}</span><button type="button" class="code-copy" data-copy aria-label="复制代码">${copyIcon}${checkIcon}<span>复制</span></button></div>${highlighted}</div>`;
  };

  return md;
}
