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

/**
 * Devuelve { groups, summary } con la información C2PA del archivo, o null si no tiene.
 * `grouped` es la lectura -G1 -a ya hecha del archivo original.
 */
export async function readC2pa(exiftool, filePath, grouped, tmpDir) {
  const geobKey = Object.keys(grouped).find(
    (k) => /:GEOB-Mime$/.test(k) && grouped[k] === 'application/c2pa'
  );
  const hasNativeJumbf = Object.keys(grouped).some((k) => k.startsWith('JUMBF:'));
  if (!geobKey && !hasNativeJumbf) return null;

  let source = filePath;
  let tmpFile = null;
  const groups = {};
  try {
    if (geobKey) {
      tmpFile = path.join(tmpDir, `${randomBytes(16).toString('hex')}.c2pa`);
      const group = geobKey.slice(0, geobKey.indexOf(':'));
      await exiftool.extractBinaryTag(`${group}:GEOB-Data`, filePath, tmpFile);
      source = tmpFile;

      const raw = await exiftool.readRaw(tmpFile, ['-G1', '-a', '-struct']);
      for (const [key, value] of Object.entries(raw)) {
        const idx = key.indexOf(':');
        if (idx <= 0) continue;
        const g = key.slice(0, idx);
        if (SKIP_GROUPS.has(g)) continue;
        (groups[`C2PA ${g}`] ??= {})[key.slice(idx + 1)] = value;
      }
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

  return { groups, summary: buildC2paSummary(groups, grouped) };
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

// Resumen corto para las tarjetas: quién lo generó y si se declara hecho con IA.
function buildC2paSummary(groups, grouped) {
  const all = { ...grouped };
  for (const [g, tags] of Object.entries(groups)) {
    for (const [t, v] of Object.entries(tags)) all[`${g}:${t}`] = v;
  }
  const find = (re) => Object.entries(all).find(([k]) => re.test(k))?.[1];

  const text = JSON.stringify(Object.values(all));
  const aiGenerated = /trainedAlgorithmicMedia|compositeWithTrainedAlgorithmicMedia/.test(text);

  const generator = find(/:Claim_generator_info$/);
  const author = find(/:Author$/);
  const signedBy = find(/^C2PA Firma:SignedBy$/);

  return {
    generator: generator?.name || (typeof generator === 'string' ? generator : null) || find(/:Claim_generator$/) || null,
    author: author?.name || (typeof author === 'string' ? author : null),
    aiGenerated,
    signedBy: signedBy || null,
    timeStamp: find(/^C2PA Firma:TimeStamp$/) || null,
  };
}
