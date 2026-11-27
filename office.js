// Inspección interna de documentos Office Open XML (docx, xlsx, pptx y variantes).
//
// ExifTool lee las propiedades (docProps) pero no lo que hay dentro del documento.
// Aquí se abre el paquete (un contenedor ZIP) y se buscan datos que delatan origen
// o autoría: comentarios, control de cambios, hojas ocultas, macros, objetos y
// plantillas externas, propiedades personalizadas y la cámara/GPS de las fotos
// pegadas. Solo se procesan documentos: ningún otro tipo de archivo pasa por aquí.
import { inflateRawSync } from 'node:zlib';
import { randomBytes } from 'node:crypto';
import { readFile, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const OOXML_TYPES = new Set([
  'DOCX', 'DOCM', 'DOTX', 'DOTM',
  'XLSX', 'XLSM', 'XLTX', 'XLTM', 'XLSB',
  'PPTX', 'PPTM', 'POTX', 'POTM', 'PPSX', 'PPSM',
]);

// Límites contra documentos malformados o diseñados para agotar memoria.
const MAX_DOC_SIZE = 200 * 1024 * 1024;
const MAX_ENTRIES = 20_000;
const MAX_XML = 40 * 1024 * 1024;
const MAX_MEDIA = 30 * 1024 * 1024;
const MAX_MEDIA_SCAN = 25;
const MAX_THUMB = 256 * 1024;
const IMAGE_EXT = /\.(jpe?g|tiff?|heic|heif|png|webp)$/i;

export async function inspectOffice(exiftool, filePath, fileType, tmpDir) {
  if (!OOXML_TYPES.has(fileType)) return null;
  if ((await stat(filePath)).size > MAX_DOC_SIZE) return null;

  const zip = openZip(await readFile(filePath));
  if (!zip) return null;
  const names = [...zip.entries.keys()];
  const xml = (name) => zip.read(name, MAX_XML)?.toString('utf8') ?? null;

  const out = {
    commentAuthors: countBy(commentAuthors(zip, names, xml)),
    revisionAuthors: countBy(revisionAuthors(xml)),
    hiddenSheets: hiddenSheets(xml),
    macros: names.some((n) => /vbaProject\.bin$/i.test(n)),
    embeddedObjects: names.filter((n) => /\/embeddings\//i.test(n)).map((n) => n.split('/').pop()),
    external: externalRelations(names, xml),
    customProps: customProps(xml),
    media: { total: 0, withMetadata: [] },
    thumbnail: null,
  };

  // Imágenes incrustadas: se extraen a un temporal y se leen con ExifTool.
  const media = names.filter((n) => /\/media\//i.test(n) && IMAGE_EXT.test(n));
  out.media.total = media.length;
  for (const name of media.slice(0, MAX_MEDIA_SCAN)) {
    const buf = zip.read(name, MAX_MEDIA);
    if (!buf) continue;
    const tmp = path.join(tmpDir, `${randomBytes(16).toString('hex')}${path.extname(name).toLowerCase()}`);
    try {
      await writeFile(tmp, buf);
      const t = await exiftool.read(tmp, ['-n']);
      const info = {
        name: name.split('/').pop(),
        camera: [t.Make, t.Model].filter(Boolean).join(' ') || null,
        date: str(t.DateTimeOriginal || t.CreateDate),
        software: t.Software || null,
        gps: typeof t.GPSLatitude === 'number' && typeof t.GPSLongitude === 'number'
          ? `${t.GPSLatitude}, ${t.GPSLongitude}` : null,
      };
      if (info.camera || info.date || info.gps) out.media.withMetadata.push(info);
    } catch {
      // imagen dañada o formato no soportado: se ignora
    } finally {
      unlink(tmp).catch(() => {});
    }
  }

  // Miniatura del documento (la que muestra el explorador de archivos).
  const thumbName = names.find((n) => /^docProps\/thumbnail\.(jpe?g|png)$/i.test(n));
  if (thumbName) {
    const buf = zip.read(thumbName, MAX_THUMB);
    if (buf) out.thumbnail = `data:image/${/png$/i.test(thumbName) ? 'png' : 'jpeg'};base64,${buf.toString('base64')}`;
  }
  return out;
}

// ---------- Lecturas de XML ----------

function commentAuthors(zip, names, xml) {
  const authors = [];
  // Word: <w:comment w:author="…">
  const word = xml('word/comments.xml');
  if (word) for (const m of word.matchAll(/<w:comment\b[^>]*\bw:author="([^"]*)"/g)) authors.push(m[1]);
  // Excel (notas): <authors><author>…</author></authors> y cada <comment authorId="n">
  for (const n of names.filter((x) => /^xl\/comments\d*\.xml$/i.test(x))) {
    const doc = xml(n) || '';
    const list = [...doc.matchAll(/<author>([^<]*)<\/author>/g)].map((m) => m[1]);
    for (const m of doc.matchAll(/<comment\b[^>]*\bauthorId="(\d+)"/g)) authors.push(list[+m[1]] ?? '(desconocido)');
  }
  // Excel (comentarios en hilo): personId → xl/persons/person.xml
  const persons = xml('xl/persons/person.xml');
  if (persons) {
    const byId = Object.fromEntries(
      [...persons.matchAll(/<person\b[^>]*\bdisplayName="([^"]*)"[^>]*\bid="([^"]*)"/g)].map((m) => [m[2], m[1]])
    );
    for (const n of names.filter((x) => /^xl\/threadedComments\/.+\.xml$/i.test(x))) {
      for (const m of (xml(n) || '').matchAll(/<threadedComment\b[^>]*\bpersonId="([^"]*)"/g)) {
        authors.push(byId[m[1]] ?? '(desconocido)');
      }
    }
  }
  // PowerPoint: commentAuthors.xml (clásico) o authors.xml (moderno)
  const pAuthors = xml('ppt/commentAuthors.xml') || xml('ppt/authors.xml');
  if (pAuthors) {
    const byId = Object.fromEntries(
      [...pAuthors.matchAll(/<p\d*:(?:cmAuthor|author)\b[^>]*\bid="([^"]*)"[^>]*\bname="([^"]*)"/g)].map((m) => [m[1], m[2]])
    );
    for (const n of names.filter((x) => /^ppt\/comments\/.+\.xml$/i.test(x))) {
      for (const m of (xml(n) || '').matchAll(/<p\d*:cm\b[^>]*\bauthorId="([^"]*)"/g)) authors.push(byId[m[1]] ?? '(desconocido)');
    }
  }
  return authors.map(decode);
}

// Word: cambios sin aceptar (inserciones y eliminaciones) en cuerpo, encabezados y notas.
function revisionAuthors(xml) {
  const parts = ['word/document.xml', 'word/footnotes.xml', 'word/endnotes.xml'];
  const authors = [];
  for (const p of parts) {
    const doc = xml(p);
    if (doc) for (const m of doc.matchAll(/<w:(?:ins|del)\b[^>]*\bw:author="([^"]*)"/g)) authors.push(decode(m[1]));
  }
  return authors;
}

function hiddenSheets(xml) {
  const wb = xml('xl/workbook.xml');
  if (!wb) return [];
  return [...wb.matchAll(/<sheet\b[^>]*>/g)]
    .map((m) => m[0])
    .filter((tag) => /\bstate="(hidden|veryHidden)"/.test(tag))
    .map((tag) => ({
      name: decode(/\bname="([^"]*)"/.exec(tag)?.[1] || '?'),
      veryHidden: /veryHidden/.test(tag),
    }));
}

// Relaciones a recursos fuera del documento. Los hipervínculos solo se cuentan;
// plantillas, objetos OLE, libros vinculados e imágenes enlazadas se listan.
function externalRelations(names, xml) {
  const hyperlinks = new Set();
  const other = [];
  for (const n of names.filter((x) => /\.rels$/i.test(x))) {
    for (const m of (xml(n) || '').matchAll(/<Relationship\b[^>]*>/g)) {
      const tag = m[0];
      if (!/TargetMode="External"/.test(tag)) continue;
      const type = (/\bType="([^"]*)"/.exec(tag)?.[1] || '').split('/').pop();
      const target = decode(/\bTarget="([^"]*)"/.exec(tag)?.[1] || '');
      if (type === 'hyperlink') hyperlinks.add(target);
      else if (!other.some((o) => o.type === type && o.target === target)) other.push({ type, target: target.slice(0, 300) });
    }
  }
  return { hyperlinks: hyperlinks.size, other };
}

function customProps(xml) {
  const doc = xml('docProps/custom.xml');
  if (!doc) return [];
  return [...doc.matchAll(/<property\b[^>]*\bname="([^"]*)"[^>]*>\s*<vt:\w+>([^<]*)<\/vt:\w+>/g)]
    .map((m) => ({ name: decode(m[1]), value: decode(m[2]).slice(0, 200) }));
}

// ---------- Utilidades ----------

function countBy(list) {
  const counts = new Map();
  for (const a of list) counts.set(a || '(autor vacío)', (counts.get(a || '(autor vacío)') || 0) + 1);
  return [...counts].map(([name, count]) => ({ name, count }));
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function decode(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (all, e) => {
    if (e[0] === '#') {
      const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : all;
    }
    return ENTITIES[e] ?? all;
  });
}

const str = (v) => (v == null ? null : typeof v === 'object' && 'rawValue' in v ? String(v.rawValue) : String(v));

// Lector mínimo de ZIP: directorio central + entradas "stored" o "deflate".
function openZip(buf) {
  // Fin del directorio central: firma 0x06054b50 en los últimos 64 KB.
  const min = Math.max(0, buf.length - 65_557);
  let eocd = -1;
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  if (count > MAX_ENTRIES || p >= buf.length) return null;

  const entries = new Map();
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) return null;
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28);
    const elen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nlen);
    entries.set(name, { method, csize, usize, local });
    p += 46 + nlen + elen + clen;
  }

  function read(name, limit) {
    const e = entries.get(name);
    if (!e || e.usize > limit || e.local + 30 > buf.length) return null;
    if (buf.readUInt32LE(e.local) !== 0x04034b50) return null;
    const start = e.local + 30 + buf.readUInt16LE(e.local + 26) + buf.readUInt16LE(e.local + 28);
    const data = buf.subarray(start, start + e.csize);
    try {
      if (e.method === 0) return data.length <= limit ? data : null;
      if (e.method === 8) return inflateRawSync(data, { maxOutputLength: limit });
    } catch {
      // entrada dañada o más grande que el límite
    }
    return null;
  }
  return { entries, read };
}
