// Lecturas "de criterio" sobre los metadatos: indicios de IA, autoría, números de
// serie, historial de edición y alertas de posible manipulación. Todo sale de los
// tags que ExifTool ya leyó; aquí solo se interpretan.

// Generadores de IA que firman en Make/Model/Software/CreatorTool.
// (Sin palabras genéricas: "Imagen" es también "imagen" en español.)
const AI_TOOLS = /\b(Ideogram|Midjourney|DALL[·\-\s]?E|OpenAI|gpt-image|Stable ?Diffusion|SDXL|ComfyUI|AUTOMATIC1111|InvokeAI|NovelAI|Adobe Firefly|Leonardo\.?Ai|FLUX\.\d|Black Forest Labs|Google Imagen|Gemini|Sora|Runway|Krea|Bing Image Creator|Microsoft Designer|Grok|ElevenLabs|Suno|Udio)\b/i;

// Valores IPTC de DigitalSourceType que declaran IA.
const AI_SOURCE_TYPES = {
  trainedAlgorithmicMedia: 'generado por IA',
  compositeWithTrainedAlgorithmicMedia: 'incluye elementos generados por IA',
  compositeSynthetic: 'composición sintética',
  algorithmicallyEnhanced: 'mejorado por algoritmo',
};

// Texto libre que declara IA (Credit, Description…).
const AI_TEXT = /made with .*\bAI\b|\bAI[- ]generated\b|generated (with|by) .*\bAI\b|\bgenerad[oa] (con|por) (IA|inteligencia artificial)\b|\bcread[oa] con IA\b/i;

// Editores: si aparecen como software, la imagen pasó por edición.
const EDITORS = /Photoshop|Lightroom|GIMP|Affinity|Pixelmator|Snapseed|PicsArt|Canva|Luminar|Capture One|DxO|darktable|RawTherapee|Paint\.NET|PaintShop|Krita|Facetune|Meitu|VSCO|Illustrator|Photopea|Fotor|CapCut|InShot/i;

// Extensiones equivalentes a la que reporta ExifTool en FileTypeExtension.
const EXT_ALIASES = {
  jpg: ['jpg', 'jpeg', 'jpe', 'jfif'],
  tif: ['tif', 'tiff'],
  heic: ['heic', 'heif', 'hif'],
  heif: ['heic', 'heif', 'hif'],
  mov: ['mov', 'qt'],
  mp4: ['mp4', 'm4v'],
  m4a: ['m4a', 'mp4', 'aac'],
  mkv: ['mkv', 'webm'],
  webm: ['webm', 'mkv'],
  // Sin Archive::Zip, ExifTool reporta los Office/OpenDocument como ZIP genérico.
  zip: ['zip', 'docx', 'docm', 'dotx', 'dotm', 'xlsx', 'xlsm', 'xltx', 'xltm', 'pptx', 'pptm', 'potx', 'ppsx', 'ppsm', 'odt', 'ods', 'odp'],
  // Hoja de cálculo XML de Excel 2003, que suele guardarse como .xls.
  xml: ['xml', 'xls'],
  html: ['html', 'htm', 'xhtml', 'shtml'],
  // MHTML (página guardada en un solo archivo): ExifTool lo ve como texto o MIME.
  txt: ['txt', 'mhtml', 'mht'],
  eml: ['eml', 'mhtml', 'mht'],
  doc: ['doc', 'dot'],
  xls: ['xls', 'xlt'],
  ppt: ['ppt', 'pps', 'pot'],
};

const list = (v) => (v == null || v === '' ? [] : Array.isArray(v) ? v : [v]);
const str = (v) => (v == null ? null : typeof v === 'object' && 'rawValue' in v ? String(v.rawValue) : String(v));
const firstText = (...vals) => vals.flatMap(list).map(str).map((s) => s?.trim()).find(Boolean) || null;

// Tipos de documento (Office, OpenDocument, PDF…): cambian textos y tarjetas.
const DOC_MIME = /^(application\/(vnd\.openxmlformats|vnd\.ms-|msword|vnd\.oasis\.opendocument|pdf|rtf|xhtml)|text\/html|multipart\/related|message\/rfc822)/;

export function buildInsights(tags, c2pa, file, office = null, web = null) {
  const isDocument = Boolean(web) || DOC_MIME.test(String(tags.MIMEType || ''));
  const ai = detectAi(tags, c2pa);
  const history = editHistory(tags);
  const lastAgent = [...history].reverse().find((h) => h.software)?.software || null;

  const camera = firstText(tags.SerialNumber, tags.BodySerialNumber, tags.CameraSerialNumber, tags.InternalSerialNumber);
  const lens = firstText(tags.LensSerialNumber);

  return {
    ai,
    // Si quien firma como "cámara" es un generador de IA, no es un dispositivo.
    makeIsAi: AI_TOOLS.test(`${tags.Make || ''} ${tags.Model || ''}`),
    software: firstText(tags.Software, tags.CreatorTool, tags.EncodingTool, tags.HistorySoftwareAgent)
      || lastAgent
      // "Microsoft Office Word" + AppVersion 16; LibreOffice ya trae la versión en el nombre.
      || (tags.Application ? `${tags.Application}${tags.AppVersion && !/\d/.test(tags.Application) ? ` ${tags.AppVersion}` : ''}` : null)
      || firstText(tags.Producer, tags.Generator, tags.ProgID),
    isDocument,
    document: isDocument ? documentInfo(tags) : null,
    office,
    author: firstText(tags.Artist, tags.Creator, tags['By-line'], tags.XPAuthor, tags.Author, tags.OwnerName),
    copyright: firstText(tags.Copyright, tags.Rights, tags.CopyrightNotice),
    credit: firstText(tags.Credit, tags.Source),
    serials: camera || lens ? { camera, lens } : null,
    history,
    alerts: [
      ...buildAlerts(tags, file, history, isDocument),
      ...(isDocument ? documentAlerts(tags, office) : []),
      ...webAlerts(web),
    ],
  };
}

// Propiedades de documento que ExifTool lee de docProps (Office) o del diccionario Info (PDF).
function documentInfo(tags) {
  const n = (v) => (v == null || v === '' || v === 0 || v === '0' ? null : v);
  return {
    title: firstText(tags.Title),
    lastModifiedBy: firstText(tags.LastModifiedBy, tags.LastAuthor),
    company: firstText(tags.Company),
    manager: firstText(tags.Manager),
    template: firstText(tags.Template),
    editTime: n(str(tags.TotalEditTime)),
    revision: n(tags.RevisionNumber),
    pages: n(tags.Pages ?? tags.PageCount),
    words: n(tags.Words),
    slides: n(tags.Slides),
    hiddenSlides: n(tags.HiddenSlides),
    lastPrinted: n(str(tags.LastPrinted)),
    producer: firstText(tags.Producer),
  };
}

function webAlerts(web) {
  if (!web) return [];
  const alerts = [];
  if (web.savedFrom) {
    const extra = [web.savedDate ? `el ${web.savedDate}` : null, web.savedWith ? `con ${web.savedWith}` : null].filter(Boolean).join(' ');
    alerts.push({ level: 'info', text: `Página guardada desde ${web.savedFrom}${extra ? ` ${extra}` : ''}.` });
  }
  const canonicalHost = hostOf(web.canonical);
  const savedHost = hostOf(web.savedFrom);
  // Solo se comparan URL web: una ruta file:// local no dice nada del sitio.
  if (canonicalHost && savedHost && canonicalHost !== savedHost) {
    alerts.push({ level: 'warn', text: `La URL canónica (${web.canonical}) es de otro sitio que la URL de donde se guardó: puede ser una copia o un espejo.` });
  }
  if (web.base && /^https?:/i.test(web.base) && !web.savedFrom) {
    alerts.push({ level: 'info', text: `Las rutas relativas apuntan a ${web.base} (etiqueta <base>).` });
  }
  return alerts;
}

function hostOf(url) {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? u.hostname.replace(/^www\./, '') : null;
  } catch {
    return null;
  }
}

function documentAlerts(tags, office) {
  const alerts = [];
  const creator = firstText(tags.Creator, tags.Author);
  const lastBy = firstText(tags.LastModifiedBy);
  if (creator && lastBy && creator.toLowerCase() !== lastBy.toLowerCase()) {
    alerts.push({ level: 'info', text: `Creado por «${creator}» y modificado por última vez por «${lastBy}».` });
  }

  // Impreso antes de su fecha de creación: el contenido viene de un documento anterior.
  const printedBeforeCreated = minutesBetween(tags.LastPrinted, tags.CreateDate);
  if (printedBeforeCreated != null && printedBeforeCreated > 60) {
    alerts.push({
      level: 'warn',
      text: `Se imprimió (${str(tags.LastPrinted)}) antes de su fecha de creación (${str(tags.CreateDate)}): probablemente se copió de un documento anterior.`,
    });
  }

  const template = firstText(tags.Template);
  if (template && !/^Normal(Email)?\.dot[mx]?$/i.test(template)) {
    alerts.push({ level: 'info', text: `Basado en la plantilla «${template}».` });
  }
  if (Number(tags.HiddenSlides) > 0) {
    alerts.push({ level: 'warn', text: `Tiene ${tags.HiddenSlides} diapositiva(s) oculta(s).` });
  }

  if (!office) return alerts;
  const people = (list) => list.map((a) => `${a.name} (${a.count})`).join(', ');
  if (office.revisionAuthors.length) {
    alerts.push({ level: 'warn', text: `Tiene cambios registrados sin aceptar (control de cambios) de: ${people(office.revisionAuthors)}.` });
  }
  if (office.commentAuthors.length) {
    alerts.push({ level: 'info', text: `Comentarios de: ${people(office.commentAuthors)}.` });
  }
  if (office.hiddenSheets.length) {
    const names = office.hiddenSheets.map((h) => `«${h.name}»${h.veryHidden ? ' (muy oculta: solo visible con VBA)' : ''}`);
    alerts.push({ level: 'warn', text: `Hojas ocultas: ${names.join(', ')}.` });
  }
  if (office.macros) {
    alerts.push({ level: 'warn', text: 'Contiene macros (VBA). No lo abras con las macros habilitadas si no confías en el origen.' });
  }
  if (office.embeddedObjects.length) {
    alerts.push({ level: 'info', text: `Objetos incrustados: ${office.embeddedObjects.slice(0, 10).join(', ')}${office.embeddedObjects.length > 10 ? '…' : ''}.` });
  }
  for (const ext of office.external.other) {
    const remote = /^(https?:|ftp:|\\\\)/i.test(ext.target); // web, FTP o ruta de red (\\servidor\…)
    const label = { attachedTemplate: 'Plantilla externa', oleObject: 'Objeto OLE vinculado', externalLinkPath: 'Libro vinculado', image: 'Imagen enlazada', frame: 'Marco externo' }[ext.type] || `Recurso externo (${ext.type})`;
    alerts.push({ level: remote ? 'warn' : 'info', text: `${label}: ${ext.target}` });
  }
  if (office.external.hyperlinks) {
    alerts.push({ level: 'info', text: `${office.external.hyperlinks} hipervínculo(s) a sitios externos.` });
  }
  if (office.customProps.length) {
    alerts.push({
      level: 'info',
      text: `Propiedades personalizadas (pueden venir del documento original): ${office.customProps.map((p) => `${p.name} = ${p.value}`).join(' · ')}.`,
    });
  }
  for (const m of office.media.withMetadata) {
    const parts = [m.camera, m.date, m.software, m.gps ? `GPS ${m.gps}` : null].filter(Boolean).join(' · ');
    alerts.push({ level: m.gps ? 'warn' : 'info', text: `Imagen incrustada ${m.name} conserva metadatos: ${parts}.` });
  }
  return alerts;
}

function detectAi(tags, c2pa) {
  const sources = [];
  if (c2pa?.aiGenerated) {
    const who = c2pa.signedBy || c2pa.generator;
    sources.push(`C2PA: generado por IA${who ? ` (firmado por ${who})` : ''}`);
  }

  for (const v of list(tags.DigitalSourceType)) {
    const key = String(v).split('/').pop();
    if (AI_SOURCE_TYPES[key]) sources.push(`IPTC DigitalSourceType: ${AI_SOURCE_TYPES[key]}`);
  }

  for (const field of ['Credit', 'Description', 'ImageDescription', 'Caption-Abstract', 'UserComment', 'Comment']) {
    const val = firstText(tags[field]);
    if (val && AI_TEXT.test(val)) sources.push(`${field}: "${val.slice(0, 80)}"`);
  }

  for (const field of ['Make', 'Model', 'Software', 'CreatorTool']) {
    const val = firstText(tags[field]);
    if (val && AI_TOOLS.test(val)) sources.push(`${field}: ${val}`);
  }

  // Parámetros de generación en chunks de texto PNG (A1111, ComfyUI, InvokeAI, NovelAI).
  const genFields = ['Parameters', 'Prompt', 'Workflow', 'Sd-metadata', 'Invokeai_metadata', 'Dream'];
  const found = genFields.filter((f) => tags[f] != null && tags[f] !== '');
  if (found.length) sources.push(`Parámetros de generación incrustados (${found.join(', ')})`);

  const unique = [...new Set(sources)];
  return unique.length ? { detected: true, sources: unique } : null;
}

// xmpMM:History → [{ when, action, software, params }] en orden cronológico del archivo.
function editHistory(tags) {
  return list(tags.History)
    .filter((h) => h && typeof h === 'object')
    .map((h) => ({
      when: str(h.When),
      action: str(h.Action),
      software: str(h.SoftwareAgent),
      params: str(h.Parameters),
    }))
    .filter((h) => h.action || h.software);
}

function buildAlerts(tags, file, history, isDocument) {
  const alerts = [];

  // 1. La extensión del nombre no corresponde al contenido real.
  const real = String(tags.FileTypeExtension || '').toLowerCase();
  const named = (file.originalname.match(/\.([^.]+)$/)?.[1] || '').toLowerCase();
  if (real && named && !(EXT_ALIASES[real] || [real]).includes(named)) {
    alerts.push({
      level: 'warn',
      text: `La extensión .${named} no corresponde al contenido: en realidad es ${tags.FileType || real.toUpperCase()}.`,
    });
  }

  // 2. Fecha de modificación posterior a la de captura.
  const original = tags.DateTimeOriginal || tags.CreateDate;
  const modified = tags.ModifyDate;
  const gap = minutesBetween(original, modified);
  // En documentos editar después de crear es lo normal: solo se avisa en fotos y videos.
  if (!isDocument && gap != null && gap > 1) {
    alerts.push({
      level: 'warn',
      text: `Modificado ${humanGap(gap)} después de ${isDocument ? 'su creación' : 'la captura'} (${str(original)} → ${str(modified)}).`,
    });
  }

  // 3. Pasó por un editor.
  const editors = [...new Set(
    [tags.Software, tags.CreatorTool, ...history.map((h) => h.software)]
      .map(str).filter((s) => s && EDITORS.test(s))
  )];
  if (editors.length) {
    alerts.push({ level: 'info', text: `Procesado con software de edición: ${editors.join(', ')}.` });
  }
  if (history.length) {
    alerts.push({ level: 'info', text: `El archivo guarda ${history.length} pasos de historial de edición (XMP).` });
  }

  // 4. Avisos del propio ExifTool (archivo dañado, metadatos inconsistentes…).
  for (const w of list(tags.warnings).concat(list(tags.Warning))) {
    const t = String(w).replace(/^Warning:\s*/i, '');
    if (t && !alerts.some((a) => a.text.includes(t))) alerts.push({ level: 'info', text: `ExifTool: ${t}` });
  }
  return alerts;
}

// Diferencia en minutos entre dos fechas EXIF. Si a alguna le falta la zona horaria,
// se comparan como hora local de reloj (es lo que guardan las cámaras).
function minutesBetween(a, b) {
  const pa = parseExif(a);
  const pb = parseExif(b);
  if (!pa || !pb) return null;
  const sameBasis = pa.offset != null && pb.offset != null;
  const ta = pa.local - (sameBasis ? pa.offset : 0) * 60_000;
  const tb = pb.local - (sameBasis ? pb.offset : 0) * 60_000;
  return (tb - ta) / 60_000;
}

function parseExif(v) {
  const s = str(v);
  const m = s && /^(\d{4})[:-](\d{2})[:-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?/.exec(s);
  if (!m) return null;
  const local = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  let offset = null;
  if (m[7] === 'Z') offset = 0;
  else if (m[7]) {
    const sign = m[7][0] === '-' ? -1 : 1;
    const d = m[7].slice(1).replace(':', '');
    offset = sign * (Number(d.slice(0, 2)) * 60 + Number(d.slice(2)));
  }
  return { local, offset };
}

function humanGap(min) {
  if (min < 60) return `${Math.round(min)} min`;
  if (min < 60 * 48) return `${Math.round(min / 60)} h`;
  return `${Math.round(min / 1440)} días`;
}
