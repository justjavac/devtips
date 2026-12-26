function parseDecls(styleStr) {
  const out = {};
  for (const part of String(styleStr || '').split(';')) {
    const idx = part.indexOf(':');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

function clsList(node) {
  const cls = node.properties?.class;
  if (!cls) return [];
  return Array.isArray(cls) ? cls.map(String) : String(cls).split(/\s+/).filter(Boolean);
}

function propKey(props) {
  const cls = Array.isArray(props.class) ? props.class.join(' ') : props.class || '';
  const style = props.style || '';
  const extra = Object.keys(props).filter((k) => k !== 'class' && k !== 'style').sort();
  if (extra.length) return JSON.stringify(props);
  return `${cls}|${style}`;
}

function sameNodeShape(a, b) {
  return a && b && a.type === 'element' && b.type === 'element' && a.tagName === b.tagName && propKey(a.properties) === propKey(b.properties);
}

function pushChild(list, node) {
  if (node?.type === 'text' && list.length && list[list.length - 1].type === 'text') {
    list[list.length - 1].value += node.value;
    return;
  }
  if (sameNodeShape(list[list.length - 1], node)) {
    list[list.length - 1].children.push(...(node.children || []));
    return;
  }
  list.push(node);
}

export function createCompactShikiTransformer(palette) {
  return {
    name: 'compact-shiki-palette',
    enforce: 'post',
    code(codeNode) {
      const preDecls = parseDecls(this.pre?.properties?.style || '');
      const defL = (preDecls['--shiki-light'] || '').toLowerCase();
      const defD = (preDecls['--shiki-dark'] || '').toLowerCase();

      for (const lineNode of codeNode.children || []) {
        if (lineNode?.type !== 'element' || !Array.isArray(lineNode.children)) continue;
        const nextChildren = [];
        for (const child of lineNode.children) {
          if (child?.type !== 'element' || child.tagName !== 'span' || !child.properties?.style) {
            pushChild(nextChildren, child);
            continue;
          }

          const decls = parseDecls(child.properties.style);
          const rawL = decls['--shiki-light'];
          const rawD = decls['--shiki-dark'];
          if (!rawL || !rawD) {
            pushChild(nextChildren, child);
            continue;
          }
          delete decls['--shiki-light'];
          delete decls['--shiki-dark'];
          const restEntries = Object.entries(decls);
          const restStyle = restEntries.map(([k, v]) => `${k}:${v}`).join(';');

          const isDefaultFg = rawL.toLowerCase() === defL && rawD.toLowerCase() === defD;
          if (isDefaultFg && !restStyle) {
            for (const gc of child.children || []) pushChild(nextChildren, gc);
            continue;
          }

          const key = `${rawL.toLowerCase()}|${rawD.toLowerCase()}`;
          let id = palette.map.get(key);
          if (id === undefined && !palette.sealed) {
            id = palette.map.size;
            palette.map.set(key, id);
            palette.rules.push(
              `.code-block .shiki .s${id}{--shiki-light:${rawL};--shiki-dark:${rawD}}`,
            );
          }

          const cls = clsList(child).filter((c) => c !== 'line');
          const props = {};
          if (id !== undefined) {
            cls.push(`s${id}`);
          } else {
            props.style = restStyle
              ? `--shiki-light:${rawL};--shiki-dark:${rawD};${restStyle}`
              : child.properties.style;
          }
          if (restStyle && id !== undefined) props.style = restStyle;
          if (cls.length) props.class = cls.join(' ');
          pushChild(nextChildren, { type: 'element', tagName: 'span', properties: props, children: child.children || [] });
        }
        lineNode.children = nextChildren;
      }
      return codeNode;
    },
  };
}

export function buildPaletteCss(palette) {
  return palette.rules.join('\n');
}
