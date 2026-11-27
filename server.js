import express from 'express';
import multer from 'multer';
import { exiftool } from 'exiftool-vendored';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readC2pa } from './c2pa.js';
import { buildInsights } from './insights.js';
import { inspectOffice } from './office.js';
import { inspectHtml } from './html.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const MAX_FILE_SIZE = 1024 * 1024 * 1024; // 1 GB
const UPLOAD_DIR = path.join(os.tmpdir(), 'metalens-uploads');

await mkdir(UPLOAD_DIR, { recursive: true });

// Los archivos suben con nombre aleatorio: nunca se usa el nombre original en disco.
const storage = multer.diskStorage({
  destination: UPLOAD_DIR,
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).slice(0, 10).replace(/[^.\w]/g, '');
    cb(null, `${randomBytes(16).toString('hex')}${ext}`);
  },
});
const upload = multer({ storage, limits: { fileSize: MAX_FILE_SIZE } });

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

function ffprobe(filePath) {
  return new Promise((resolve) => {
    execFile(
      'ffprobe',
      ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
      { timeout: 30_000, maxBuffer: 10 * 1024 * 1024 },
      (err, stdout) => {
        if (err) return resolve(null);
        try {
          resolve(JSON.parse(stdout));
        } catch {
          resolve(null);
        }
      }
    );
  });
}

function buildSummary(tags, probe, file, preciseGps) {
  const s = {
    fileName: file.originalname,
    fileSize: file.size,
    mimeType: tags.MIMEType || file.mimetype,
    fileType: tags.FileType,
    width: tags.ImageWidth,
    height: tags.ImageHeight,
    createDate: tags.SubSecDateTimeOriginal?.toString()
      || tags.DateTimeOriginal?.toString()
      || tags.CreateDate?.toString()
      || tags.MediaCreateDate?.toString()
      || null,
    make: tags.Make || null,
    model: tags.Model || null,
    lens: tags.LensModel || tags.LensID || null,
    iso: tags.ISO || null,
    aperture: tags.FNumber ? `f/${tags.FNumber}` : null,
    shutter: tags.ShutterSpeedValue || tags.ExposureTime || null,
    focalLength: tags.FocalLength || null,
    software: tags.Software || tags.EncodingTool || null,
    // Offset UTC del momento de captura y, si se puede inferir (GPS/offsets), la zona IANA.
    timezone: [
      tags.OffsetTimeOriginal || tags.OffsetTime || null,
      tags.tz && tags.tz !== 'UTC' ? tags.tz : null,
    ].filter(Boolean).join(' · ') || null,
    gps: null,
    video: null,
  };

  // preciseGps viene de una lectura con -n: decimales completos y signo aplicado.
  const lat = preciseGps?.GPSLatitude ?? tags.GPSLatitude;
  const lon = preciseGps?.GPSLongitude ?? tags.GPSLongitude;
  if (typeof lat === 'number' && typeof lon === 'number') {
    s.gps = {
      latitude: lat,
      longitude: lon,
      altitude: preciseGps?.GPSAltitude ?? tags.GPSAltitude ?? null,
    };
  }

  if (probe) {
    const v = probe.streams?.find((st) => st.codec_type === 'video');
    const a = probe.streams?.find((st) => st.codec_type === 'audio');
    s.video = {
      duration: probe.format?.duration ? Number(probe.format.duration) : null,
      bitRate: probe.format?.bit_rate ? Number(probe.format.bit_rate) : null,
      container: probe.format?.format_long_name || null,
      videoCodec: v ? `${v.codec_name}${v.profile ? ` (${v.profile})` : ''}` : null,
      resolution: v ? `${v.width}×${v.height}` : null,
      frameRate: v?.avg_frame_rate && v.avg_frame_rate !== '0/0'
        ? Math.round((parseFraction(v.avg_frame_rate) + Number.EPSILON) * 100) / 100
        : null,
      pixelFormat: v?.pix_fmt || null,
      audioCodec: a?.codec_name || null,
      audioChannels: a?.channels || null,
      sampleRate: a?.sample_rate ? Number(a.sample_rate) : null,
    };
    if (!s.width && v) { s.width = v.width; s.height = v.height; }
  }
  return s;
}

// Miniatura JPEG incrustada en el EXIF (IFD1). Se devuelve como data URL para
// compararla con la imagen: si no coinciden, la foto se recortó o retocó después.
const MAX_THUMB = 256 * 1024;
async function readThumbnail(filePath, grouped) {
  const key = Object.keys(grouped).find((k) => /:ThumbnailImage$/.test(k));
  if (!key) return null;
  const out = path.join(UPLOAD_DIR, `${randomBytes(16).toString('hex')}.thumb.jpg`);
  try {
    await exiftool.extractThumbnail(filePath, out);
    const buf = await readFile(out);
    if (!buf.length || buf.length > MAX_THUMB || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
    return `data:image/jpeg;base64,${buf.toString('base64')}`;
  } catch {
    return null;
  } finally {
    unlink(out).catch(() => {});
  }
}

// busboy (multer) decodifica el nombre del archivo como latin1 y los acentos
// quedan como "Ã©". Si los bytes forman UTF-8 válido, se reinterpreta.
function utf8Name(name) {
  const fixed = Buffer.from(name, 'latin1').toString('utf8');
  return fixed.includes('\uFFFD') ? name : fixed;
}

// Convierte fracciones tipo "30000/1001" de ffprobe a número.
function parseFraction(frac) {
  const [num, den] = frac.split('/').map(Number);
  return den ? num / den : num || 0;
}

app.post('/api/extract', upload.single('file'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No se recibió ningún archivo (campo "file").' });
  }
  const filePath = req.file.path;
  req.file.originalname = utf8Name(req.file.originalname);
  try {
    const [tags, grouped, preciseGps] = await Promise.all([
      exiftool.read(filePath),
      exiftool.readRaw(filePath, ['-G1', '-a']),
      exiftool.readRaw(filePath, ['-n', '-Composite:GPSLatitude', '-Composite:GPSLongitude', '-Composite:GPSAltitude']),
    ]);

    if (tags.Error) {
      return res.status(422).json({ error: `ExifTool no pudo leer el archivo: ${tags.Error}` });
    }

    const isVideo = /^video\//.test(tags.MIMEType || req.file.mimetype || '');
    const [probe, c2pa, thumbnail, office, web] = await Promise.all([
      isVideo ? ffprobe(filePath) : null,
      readC2pa(exiftool, filePath, grouped, UPLOAD_DIR).catch((err) => {
        console.error('Error al leer C2PA:', err);
        return null;
      }),
      readThumbnail(filePath, grouped),
      inspectOffice(exiftool, filePath, tags.FileType, UPLOAD_DIR).catch((err) => {
        console.error('Error al inspeccionar el documento:', err);
        return null;
      }),
      inspectHtml(filePath, tags.FileType, req.file.originalname).catch((err) => {
        console.error('Error al inspeccionar el HTML:', err);
        return null;
      }),
    ]);

    // Agrupa los tags "Grupo:Tag" en { Grupo: { Tag: valor } } para la UI.
    const groups = {};
    for (const [key, value] of Object.entries(grouped)) {
      if (key === 'SourceFile' || key === 'errors' || key === 'warnings') continue;
      const idx = key.indexOf(':');
      const group = idx > 0 ? key.slice(0, idx) : 'General';
      const tag = idx > 0 ? key.slice(idx + 1) : key;
      (groups[group] ??= {})[tag] = value;
    }
    // El archivo se guarda con nombre aleatorio: restaura el nombre original
    // y oculta la ruta temporal del servidor.
    if (groups.System) {
      if (groups.System.FileName) groups.System.FileName = req.file.originalname;
      delete groups.System.Directory;
    }
    if (c2pa) {
      // Los grupos planos de ExifTool se sustituyen por los "C2PA …" estructurados.
      for (const g of c2pa.replaces) delete groups[g];
      Object.assign(groups, c2pa.groups);
    }

    const summary = buildSummary(tags, probe, req.file, preciseGps);
    summary.c2pa = c2pa?.summary || null;
    if (web) groups['HTML Origen'] = web;
    const insights = buildInsights(tags, summary.c2pa, req.file, office, web);
    if (insights.makeIsAi) { summary.make = null; summary.model = null; }
    summary.software = insights.software;
    summary.ai = insights.ai;
    summary.author = insights.author;
    summary.copyright = insights.copyright;
    summary.credit = insights.credit;
    summary.serials = insights.serials;
    summary.history = insights.history;
    summary.alerts = insights.alerts;
    summary.thumbnail = thumbnail;
    summary.isDocument = insights.isDocument;
    summary.document = insights.document;
    summary.docThumbnail = office?.thumbnail || null;
    summary.web = web;

    res.json({
      summary,
      groups,
      ffprobe: probe,
    });
  } catch (err) {
    console.error('Error al extraer metadatos:', err);
    res.status(500).json({ error: 'Error interno al procesar el archivo.' });
  } finally {
    unlink(filePath).catch(() => {});
  }
});

app.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: 'El archivo supera el límite de 1 GB.' });
  }
  console.error(err);
  res.status(500).json({ error: 'Error inesperado en el servidor.' });
});

const server = app.listen(PORT, () => {
  console.log(`MetaLens escuchando en http://localhost:${PORT}`);
});

async function shutdown() {
  await exiftool.end();
  server.close(() => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
