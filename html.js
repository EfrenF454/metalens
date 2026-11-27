// Origen de páginas web guardadas (HTML, HTM, MHTML).
//
// ExifTool lee las <meta name="…"> pero no las <meta property="…"> (Open Graph,
// article:*), ni la URL canónica, ni los comentarios que dejan los navegadores
// al guardar una página. Aquí se leen esos datos de la cabecera del archivo.
import { open } from 'node:fs/promises';

const HEAD_BYTES = 2 * 1024 * 1024;
export const HTML_TYPES = new Set(['HTML', 'XHTML', 'MHTML', 'MHT']);

export async function inspectHtml(filePath, fileType, fileName) {
  const isMhtml = /\.(mhtml?|mht)$/i.test(fileName);
  if (!HTML_TYPES.has(fileType) && !isMhtml) return null;

  const fh = await open(filePath, 'r');
  let text;
  try {
    const buf = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await fh.read(buf, 0, HEAD_BYTES, 0);
    text = buf.toString('utf8', 0, bytesRead);
  } finally {
    await fh.close();
  }

  const out = {};
  const set = (k, v) => { if (v && !out[k]) out[k] = decode(v.trim()).slice(0, 500); };

  // MHTML de Chrome/Edge: cabeceras tipo correo al inicio del archivo.
  const mhtHead = text.slice(0, 4000);
  if (/^From: <Saved by (Blink|Microsoft|Mozilla)/im.test(mhtHead) || /^Snapshot-Content-Location:/im.test(mhtHead)) {
    set('savedFrom', /^Snapshot-Content-Location:\s*(\S+)/im.exec(mhtHead)?.[1]);
    set('savedDate', /^Date:\s*(.+)$/im.exec(mhtHead)?.[1]);
    set('savedWith', /^From:\s*<Saved by ([^>]+)>/im.exec(mhtHead)?.[1]);
    // El HTML va dentro en quoted-printable: se decodifica para leer metas y acentos.
    text = qpDecode(text);
  }

  // Comentario de Internet Explorer / Chrome "Guardar como": <!-- saved from url=(0045)https://… -->
  set('savedFrom', /<!--\s*saved from url=\(\d+\)([^\s>]+)\s*-->/i.exec(text)?.[1]);

  // Extensión SingleFile: comentario con url y fecha de guardado.
  const single = /<!--\s*Page saved with SingleFile\s*([\s\S]{0,800}?)-->/i.exec(text);
  if (single) {
    set('savedWith', 'SingleFile');
    set('savedFrom', /url:\s*(\S+)/i.exec(single[1])?.[1]);
    set('savedDate', /saved date:\s*(.+)/i.exec(single[1])?.[1]);
  }

  // Metas con property= / name= que importan para saber de dónde viene la página.
  const metas = {};
  for (const m of text.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = m[0];
    const key = attr(tag, 'property') || attr(tag, 'name') || attr(tag, 'itemprop');
    const val = attr(tag, 'content');
    if (key && val && !metas[key.toLowerCase()]) metas[key.toLowerCase()] = val;
  }
  for (const m of text.matchAll(/<link\b[^>]*>/gi)) {
    if (/\brel\s*=\s*["']?canonical\b/i.test(m[0])) set('canonical', attr(m[0], 'href'));
  }
  set('canonical', metas['og:url']);
  set('siteName', metas['og:site_name'] || metas['application-name']);
  set('published', metas['article:published_time'] || metas['datepublished'] || metas['date'] || metas['dc.date'] || metas['pubdate']);
  set('modified', metas['article:modified_time'] || metas['og:updated_time'] || metas['datemodified'] || metas['last-modified']);
  set('articleAuthor', metas['article:author'] || metas['author'] || metas['dc.creator'] || metas['twitter:creator']);
  set('ogTitle', metas['og:title']);
  set('base', attr(/<base\b[^>]*>/i.exec(text)?.[0] || '', 'href'));

  return Object.keys(out).length ? out : null;
}

// Quoted-printable: quita los saltos suaves y convierte =XX en bytes UTF-8.
// Primero se pasa a bytes lo que ya no era ASCII (p. ej. cabeceras con acentos),
// para que todo el texto se reinterprete de forma uniforme.
function qpDecode(text) {
  const bytes = text
    .replace(/[^\x00-\x7f]/g, (c) => Buffer.from(c, 'utf8').toString('latin1'))
    .replace(/=\r?\n/g, '')
    .replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
  return Buffer.from(bytes, 'latin1').toString('utf8');
}

function attr(tag, name) {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  return m ? (m[1] ?? m[2] ?? m[3]) : null;
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function decode(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (all, e) => {
    if (e[0] === '#') {
      const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : all;
    }
    return ENTITIES[e.toLowerCase()] ?? all;
  });
}
