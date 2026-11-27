// Lectura de manifiestos C2PA (Content Credentials).
//
// ExifTool ya descifra el JUMBF de C2PA en JPEG/PNG, pero en audio MP3 el
// manifiesto viaja dentro de un frame ID3 GEOB (application/c2pa) y ExifTool
// solo lo reporta como "Binary data". Aquí se extrae ese bloque y se vuelve a
// pasar por ExifTool como archivo .c2pa. Además se descifran el certificado de
// firma (cadena x5chain de COSE) y el sello de tiempo RFC 3161, que ExifTool
// deja como binario en cualquier formato.
import { X509Certificate } from 'node:crypto';
import { randomBytes } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import path from 'node:path';

// Grupos del archivo .c2pa temporal que no aportan nada (describen el temporal).
const SKIP_GROUPS = new Set(['ExifTool', 'System', 'File']);

// Algoritmos COSE más comunes (RFC 9053) usados por C2PA.
const COSE_ALGS = { '-7': 'ES256', '-35': 'ES384', '-36': 'ES512', '-37': 'PS256', '-38': 'PS384', '-39': 'PS512', '-8': 'EdDSA' };

// OID id-ct-TSTInfo (1.2.840.113549.1.9.16.1.4) codificado en DER.
const TSTINFO_OID = Buffer.from('060b2a864886f70d0109100104', 'hex');

// Grupos donde ExifTool deja el manifiesto cuando lo lee directo del archivo
// (JPEG, PNG, WebP…). Jpeg2000 solo cuenta si el archivo no es de la familia JPEG 2000.
const NATIVE_GROUPS = ['JUMBF', 'CBOR', 'JSON', 'Jpeg2000'];
const JP2_TYPES = new Set(['JP2', 'J2C', 'JPX', 'JPM', 'JXL']);

/**
 * Devuelve { groups, replaces, summary } con la información C2PA del archivo, o null si no tiene.
 * `grouped` es la lectura -G1 -a ya hecha del archivo original; `replaces` son los grupos
 * de esa lectura que quedan sustituidos por los "C2PA …" (misma información, estructurada).
 */
export async function readC2pa(exiftool, filePath, grouped, tmpDir) {
  const geobKey = Object.keys(grouped).find(
    (k) => /:GEOB-Mime$/.test(k) && grouped[k] === 'application/c2pa'
  );
  const hasNativeJumbf = Object.keys(grouped).some((k) => k.startsWith('JUMBF:'));
  if (!geobKey && !hasNativeJumbf) return null;

  const nativeGroups = JP2_TYPES.has(grouped['File:FileType'])
    ? NATIVE_GROUPS.filter((g) => g !== 'Jpeg2000')
    : NATIVE_GROUPS;

  let source = filePath;
  let tmpFile = null;
  const groups = {};
  try {
    let raw;
    if (geobKey) {
      // Audio: el manifiesto va en un frame GEOB; se extrae y se lee como archivo .c2pa.
      tmpFile = path.join(tmpDir, `${randomBytes(16).toString('hex')}.c2pa`);
      const group = geobKey.slice(0, geobKey.indexOf(':'));
      await exiftool.extractBinaryTag(`${group}:GEOB-Data`, filePath, tmpFile);
      source = tmpFile;
      raw = await exiftool.readRaw(tmpFile, ['-G1', '-a', '-struct']);
    } else {
      // Imagen: ExifTool ya lo lee, pero aplanado; se relee estructurado.
      raw = await exiftool.readRaw(filePath, ['-G1', '-a', '-struct', ...nativeGroups.map((g) => `-${g}:all`)]);
    }
    for (const [key, value] of Object.entries(raw)) {
      const idx = key.indexOf(':');
      if (idx <= 0) continue;
      const g = key.slice(0, idx);
      if (SKIP_GROUPS.has(g)) continue;
      (groups[`C2PA ${g}`] ??= {})[key.slice(idx + 1)] = value;
    }

    // Valores binarios del manifiesto (base64) para descifrar firma y sello de tiempo.
    const bin = await exiftool.readRaw(source, ['-b', '-struct', '-CBOR:all']);
    const blobs = [];
    collectBase64(bin, blobs);
    const signature = decodeSignature(blobs);
    if (signature) groups['C2PA Firma'] = signature;
  } finally {
    if (tmpFile) unlink(tmpFile).catch(() => {});
  }

  return {
    groups,
    replaces: geobKey ? [] : nativeGroups,
    summary: buildC2paSummary(groups),
  };
}

// Recorre el resultado (con estructuras anidadas) y junta los valores "base64:...".
function collectBase64(value, out) {
  if (typeof value === 'string') {
    if (value.startsWith('base64:')) out.push(Buffer.from(value.slice(7), 'base64'));
  } else if (Array.isArray(value)) {
    value.forEach((v) => collectBase64(v, out));
  } else if (value && typeof value === 'object') {
    Object.values(value).forEach((v) => collectBase64(v, out));
  }
}

function decodeSignature(blobs) {
  const out = {};
  let signerCert = null;
  let tsa = null;

  for (const buf of blobs) {
    if (buf.indexOf(TSTINFO_OID) >= 0) {
      // Token de sello de tiempo: genTime es el primer GeneralizedTime tras el OID TSTInfo.
      const genTime = findGeneralizedTime(buf, buf.indexOf(TSTINFO_OID));
      const certs = findCertificates(buf);
      tsa ??= { genTime, cert: certs[0] || null };
      continue;
    }
    const certs = findCertificates(buf);
    if (certs.length && !signerCert) {
      signerCert = certs[0];
      // Cabecera protegida COSE: mapa CBOR { 1: alg, 33: x5chain }.
      const alg = coseAlg(buf);
      if (alg) out.Algorithm = alg;
      if (certs.length > 1) {
        out.CertificateChain = certs.map((c) => cn(c.subject) || c.subject).join(' → ');
      }
    }
  }

  if (signerCert) {
    out.SignedBy = cn(signerCert.subject) || signerCert.subject;
    out.SignerSubject = oneLine(signerCert.subject);
    out.Issuer = cn(signerCert.issuer) || oneLine(signerCert.issuer);
    out.ValidFrom = isoDate(signerCert.validFrom);
    out.ValidTo = isoDate(signerCert.validTo);
    out.SerialNumber = signerCert.serialNumber;
  }
  if (tsa?.genTime) {
    out.TimeStamp = tsa.genTime;
    if (tsa.cert) out.TimeStampAuthority = cn(tsa.cert.subject) || oneLine(tsa.cert.subject);
  }
  return Object.keys(out).length ? out : null;
}

// Busca certificados X.509 DER (SEQUENCE con longitud de 2 bytes) dentro del buffer.
function findCertificates(buf) {
  const certs = [];
  for (let i = 0; i < buf.length - 4; i++) {
    if (buf[i] !== 0x30 || buf[i + 1] !== 0x82) continue;
    const len = 4 + buf.readUInt16BE(i + 2);
    if (i + len > buf.length || len < 200) continue;
    try {
      certs.push(new X509Certificate(buf.subarray(i, i + len)));
      i += len - 1; // salta el certificado completo (sus SEQUENCE internas no son certificados)
    } catch {
      // no es un certificado; sigue buscando
    }
  }
  return certs;
}

// GeneralizedTime DER (tag 0x18): "YYYYMMDDHHMMSS[.fff]Z" → "YYYY-MM-DD HH:MM:SS[.fff] UTC".
function findGeneralizedTime(buf, from) {
  for (let i = from; i < buf.length - 2; i++) {
    if (buf[i] !== 0x18) continue;
    const len = buf[i + 1];
    if (len < 15 || len > 24 || i + 2 + len > buf.length) continue;
    const s = buf.toString('latin1', i + 2, i + 2 + len);
    const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\.\d+)?Z$/.exec(s);
    if (m) return `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}${m[7] || ''} UTC`;
  }
  return null;
}

// Lee la clave 1 (alg) de un mapa CBOR al inicio del buffer: a? 01 <entero>.
function coseAlg(buf) {
  if ((buf[0] & 0xe0) !== 0xa0 || buf[1] !== 0x01) return null;
  const b = buf[2];
  let n = null;
  if (b <= 0x17) n = b;
  else if (b >= 0x20 && b <= 0x37) n = -1 - (b - 0x20);
  else if (b === 0x38) n = -1 - buf[3];
  if (n == null) return null;
  return COSE_ALGS[String(n)] ? `${COSE_ALGS[String(n)]} (${n})` : String(n);
}

const cn = (dn) => /(?:^|\n)CN=([^\n]+)/.exec(dn || '')?.[1] || null;
const oneLine = (dn) => (dn || '').split('\n').filter(Boolean).join(', ');

function isoDate(str) {
  const d = new Date(str);
  return Number.isNaN(d.getTime()) ? str : d.toISOString().replace('T', ' ').replace('.000Z', ' UTC');
}

// Resumen corto para las tarjetas: quién lo generó, con qué y si se declara hecho con IA.
function buildC2paSummary(groups) {
  const cbor = groups['C2PA CBOR'] || {};
  const json = groups['C2PA JSON'] || {};
  const list = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
  const nameOf = (v) => (typeof v === 'string' ? v : v?.name || null);

  // Puede haber varios manifiestos (ingredientes): ExifTool los numera con -a como Actions, Actions1…
  const pickAll = (re) => Object.entries(cbor).filter(([k]) => re.test(k)).flatMap(([, v]) => list(v));
  const generators = pickAll(/^Claim_generator_info\d*$/i).map(nameOf).filter(Boolean);
  const legacyGen = pickAll(/^Claim_generator\d*$/i).filter((v) => typeof v === 'string');
  const actions = pickAll(/^Actions\d*$/i).flatMap((a) => list(a?.actions ?? a));

  const agents = [];
  const descriptions = [];
  for (const a of actions) {
    const ag = a?.softwareAgent;
    const agName = nameOf(ag);
    if (agName) agents.push(ag?.version != null ? `${agName} ${ag.version}` : agName);
    if (a?.description) descriptions.push(a.description);
  }

  const text = JSON.stringify(groups);
  const signedBy = groups['C2PA Firma']?.SignedBy || null;
  return {
    generator: generators[0] || legacyGen[0] || null,
    softwareAgent: [...new Set(agents)].join(', ') || null,
    actions: [...new Set(actions.map((a) => a?.action).filter(Boolean))],
    description: [...new Set(descriptions)].join(' ') || null,
    author: list(json.Author).map(nameOf).filter(Boolean)[0] || null,
    aiGenerated: /trainedAlgorithmicMedia/.test(text),
    signedBy,
    timeStamp: groups['C2PA Firma']?.TimeStamp || null,
  };
}
