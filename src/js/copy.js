export function initCopy() {
  document.addEventListener('click', async (event) => {
    const codeButton = event.target.closest('[data-copy]');
    if (codeButton) {
      const code = codeButton.closest('.code-block')?.querySelector('pre code');
      if (!code) return;
      await writeText(code.innerText);
      flash(codeButton, '已复制');
      return;
    }

    const markdownButton = event.target.closest('[data-copy-markdown]');
    if (markdownButton) {
      try {
        const res = await fetch(markdownButton.getAttribute('data-copy-markdown'));
        if (!res.ok) throw new Error('fetch failed');
        await writeText(await res.text());
        flash(markdownButton, '已复制');
      } catch {
        flash(markdownButton, '复制失败', true);
      }
    }
  });
}

async function writeText(text) {
  let copiedViaApi = false;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    try {
      await Promise.race([
        navigator.clipboard.writeText(text).then(() => {
          copiedViaApi = true;
        }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('clipboard timeout')), 500)),
      ]);
    } catch {
      copiedViaApi = false;
    }
  }
  if (!copiedViaApi) {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.top = '-9999px';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    try {
      document.execCommand('copy');
    } finally {
      textarea.remove();
    }
  }
}

function setLabel(button, label) {
  const span = button.querySelector('span:not(.code-lang)');
  if (span) {
    span.textContent = label;
    return;
  }
  for (const node of button.childNodes) {
    if (node.nodeType === Node.TEXT_NODE && node.textContent.trim()) {
      node.textContent = ` ${label}`;
      return;
    }
  }
}

function getOriginalLabel(button) {
  if (button.dataset.originalLabel) return button.dataset.originalLabel;
  const span = button.querySelector('span:not(.code-lang)');
  if (span) {
    button.dataset.originalLabel = span.textContent;
  } else {
    for (const node of button.childNodes) {
      if (node.nodeType === Node.TEXT_NODE && node.textContent.trim()) {
        button.dataset.originalLabel = node.textContent.trim();
        break;
      }
    }
  }
  return button.dataset.originalLabel || '';
}

function flash(button, text, isError = false) {
  const original = getOriginalLabel(button);
  if (button._flashTimer) clearTimeout(button._flashTimer);
  button.classList.remove('is-copied', 'is-failed');
  button.classList.add(isError ? 'is-failed' : 'is-copied');
  setLabel(button, text);
  button._flashTimer = setTimeout(() => {
    button.classList.remove('is-copied', 'is-failed');
    setLabel(button, original);
  }, 2500);
}
