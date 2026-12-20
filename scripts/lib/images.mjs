import fs from 'node:fs';
import path from 'node:path';

function readPngSize(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(24);
    const bytesRead = fs.readSync(fd, buf, 0, 24, 0);
    if (bytesRead < 24) return null;
    // PNG signature 89 50 4E 47, IHDR at offset 12..15, width at 16, height at 20 (big endian uint32)
    if (buf.toString('hex', 0, 4) !== '89504e47') return null;
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  } catch {
    return null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

export function enhanceImages(html, rootDir) {
  return html.replace(/<img\s+([^>]*?)>/g, (full, attrs) => {
    if (/\bwidth="/.test(attrs) && /\bheight="/.test(attrs)) return full;
    const srcMatch = attrs.match(/\bsrc="([^"]+)"/);
    if (!srcMatch) return full;
    const src = srcMatch[1];
    if (!src.startsWith('/') || !src.endsWith('.png')) return full;
    const relPath = decodeURIComponent(src.slice(1));
    const filePath = path.join(rootDir, 'public', relPath);
    const size = readPngSize(filePath);
    if (!size) return full;
    const cleaned = attrs.replace(/\s+(decoding|loading)="[^"]*"/g, '').trim();
    return `<img src="${src}" width="${size.width}" height="${size.height}" decoding="async" ${cleaned.replace(/\s*src="[^"]*"\s*/, ' ').trim()}>`;
  });
}
