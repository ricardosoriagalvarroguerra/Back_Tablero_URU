// Lectura de lo que publican los organismos: números y meses en español, HTML a
// texto, planillas .xlsx y PDF.

import { inflateRawSync } from 'node:zlib';
import { extractText, getDocumentProxy } from 'unpdf';

// ── español ────────────────────────────────────────────────────────────

const MESES_LARGOS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'setiembre', 'octubre', 'noviembre', 'diciembre'];
export const MESES_CORTOS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
export const MES_RE = `(${MESES_LARGOS.join('|')}|septiembre)`;

/** «setiembre», «Septiembre», «sep» → 9; null si no es un mes. */
export function mesNumero(nombre: string): number | null {
  const n = nombre.trim().toLowerCase();
  const i = MESES_CORTOS.findIndex((m) => n.startsWith(m) || (m === 'sep' && n.startsWith('set')));
  return i < 0 ? null : i + 1;
}

/** «12.524», «5,04», «-0,1», «−3,7» → número (coma decimal, punto de miles). */
export function numero(s: string): number {
  const t = s.trim().replace(/[−–]/g, '-').replace(/\s/g, '');
  const v = /^-?\d{1,3}(\.\d{3})*(,\d+)?$|^-?\d+(,\d+)?$/.test(t) ? Number(t.replace(/\./g, '').replace(',', '.')) : NaN;
  if (!Number.isFinite(v)) throw new Error(`número no reconocido: «${s}»`);
  return v;
}

export const dosDig = (n: number) => String(n).padStart(2, '0');
/** Último día del mes en ISO: (2026, 11) → '2026-11-30'. */
export const finDeMes = (anio: number, mes: number) => new Date(Date.UTC(anio, mes, 0)).toISOString().slice(0, 10);
/** '2026-11-30' → 'nov' */
export const mesCorto = (iso: string) => MESES_CORTOS[Number(iso.slice(5, 7)) - 1];
/** '2026-11-30' → 'nov 2026' */
export const mesAnio = (iso: string) => `${mesCorto(iso)} ${iso.slice(0, 4)}`;
/** '2026-11-30' → 'noviembre de 2026' */
export const mesLargo = (iso: string) => `${MESES_LARGOS[Number(iso.slice(5, 7)) - 1]} de ${iso.slice(0, 4)}`;
/** '2026-12-23' → '23-dic-2026' */
export const diaMesAnio = (iso: string) => `${Number(iso.slice(8))}-${mesCorto(iso)}-${iso.slice(0, 4)}`;

/** 1234.5 → '1.234,50' */
export function fmt(v: number, dec = 1): string {
  const [e, d] = Math.abs(v).toFixed(dec).split('.');
  const cero = !/[1-9]/.test(e + (d ?? ''));
  return `${v < 0 && !cero ? '−' : ''}${e.replace(/\B(?=(\d{3})+$)/g, '.')}${d ? `,${d}` : ''}`;
}
/** Con signo explícito: 0.17 → '+0,17' */
export const conSigno = (v: number, dec = 1) => (fmt(v, dec).startsWith('−') || !/[1-9]/.test(fmt(v, dec)) ? '' : '+') + fmt(v, dec);

// ── HTML ───────────────────────────────────────────────────────────────

const ENTIDADES: Record<string, string> = {
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', aacute: 'á', eacute: 'é', iacute: 'í', oacute: 'ó', uacute: 'ú',
  Aacute: 'Á', Eacute: 'É', Iacute: 'Í', Oacute: 'Ó', Uacute: 'Ú', ntilde: 'ñ', Ntilde: 'Ñ', uuml: 'ü',
};

export const decodificar = (s: string) =>
  s
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (_, c: string) => String.fromCodePoint(c[0].toLowerCase() === 'x' ? parseInt(c.slice(1), 16) : Number(c)))
    .replace(/&(\w+);/g, (m, n: string) => ENTIDADES[n] ?? m);

/** HTML → texto en una sola línea, sin scripts ni caracteres de ancho cero. */
export const aTexto = (html: string) =>
  decodificar(html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' '))
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

// ── PDF ────────────────────────────────────────────────────────────────

/** Texto de un PDF en una sola línea. */
export async function textoPdf(bytes: Uint8Array): Promise<string> {
  if (Buffer.from(bytes.subarray(0, 5)).toString('latin1') !== '%PDF-') throw new Error('la descarga no es un PDF');
  const pdf = await getDocumentProxy(new Uint8Array(bytes));
  const { text } = await extractText(pdf, { mergePages: true });
  return text.replace(/\s+/g, ' ').trim();
}

// ── XLSX ───────────────────────────────────────────────────────────────

export type Celda = string | number | null;
export type Hoja = { nombre: string; filas: Celda[][] };

const MAX_PARTE = 64 * 1024 * 1024;

/** Archivos de un zip por nombre (lo que usa un .xlsx: sin cifrar, store o deflate). */
function abrirZip(b: Buffer): (nombre: string) => string | null {
  let fin = b.length - 22;
  while (fin >= 0 && b.readUInt32LE(fin) !== 0x06054b50) fin--;
  if (fin < 0) throw new Error('la descarga no es una planilla .xlsx');
  const entradas = new Map<string, { metodo: number; tam: number; pos: number }>();
  let p = b.readUInt32LE(fin + 16);
  for (let i = b.readUInt16LE(fin + 10); i > 0; i--) {
    if (b.readUInt32LE(p) !== 0x02014b50) throw new Error('.xlsx dañado');
    const [nom, ext, com] = [b.readUInt16LE(p + 28), b.readUInt16LE(p + 30), b.readUInt16LE(p + 32)];
    entradas.set(b.toString('utf8', p + 46, p + 46 + nom), { metodo: b.readUInt16LE(p + 10), tam: b.readUInt32LE(p + 20), pos: b.readUInt32LE(p + 42) });
    p += 46 + nom + ext + com;
  }
  return (nombre) => {
    const e = entradas.get(nombre);
    if (!e) return null;
    const ini = e.pos + 30 + b.readUInt16LE(e.pos + 26) + b.readUInt16LE(e.pos + 28);
    const datos = b.subarray(ini, ini + e.tam);
    return (e.metodo === 0 ? datos : inflateRawSync(datos, { maxOutputLength: MAX_PARTE })).toString('utf8');
  };
}

const columna = (ref: string) => [...ref].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
const textoXml = (xml: string) =>
  decodificar([...xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '').matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join(''));

/** Hojas de un .xlsx con el valor guardado de cada celda (las fechas quedan como número de serie). */
export function leerXlsx(bytes: Uint8Array): Hoja[] {
  const parte = abrirZip(Buffer.from(bytes));
  const cadenas = [...(parte('xl/sharedStrings.xml') ?? '').matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => textoXml(m[1]));
  const destinos = new Map(
    [...(parte('xl/_rels/workbook.xml.rels') ?? '').matchAll(/<Relationship\b[^>]*>/g)].map((m) => [
      m[0].match(/\bId="([^"]+)"/)?.[1] ?? '',
      m[0].match(/\bTarget="([^"]+)"/)?.[1] ?? '',
    ]),
  );
  const hojas: Hoja[] = [];
  for (const m of (parte('xl/workbook.xml') ?? '').matchAll(/<sheet\b[^>]*>/g)) {
    const destino = destinos.get(m[0].match(/\br:id="([^"]+)"/)?.[1] ?? '');
    const xml = destino && parte(destino.startsWith('/') ? destino.slice(1) : `xl/${destino}`);
    if (!xml) continue;
    const filas: Celda[][] = [];
    for (const f of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      const n = Number(f[1].match(/\br="(\d+)"/)?.[1] ?? filas.length + 1) - 1;
      const fila: Celda[] = [];
      for (const c of (f[2] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const col = c[1].match(/\br="([A-Z]+)\d+"/)?.[1];
        const tipo = c[1].match(/\bt="(\w+)"/)?.[1];
        const crudo = c[2]?.match(/<v>([\s\S]*?)<\/v>/)?.[1];
        let v: Celda = null;
        if (tipo === 'inlineStr') v = textoXml(c[2] ?? '');
        else if (crudo != null) v = tipo === 's' ? cadenas[Number(crudo)] ?? null : tipo === 'str' ? decodificar(crudo) : tipo === 'e' ? null : Number(crudo);
        fila[col ? columna(col) : fila.length] = v;
      }
      filas[n] = Array.from(fila, (v) => v ?? null);
    }
    hojas.push({ nombre: decodificar(m[0].match(/\bname="([^"]+)"/)?.[1] ?? ''), filas: Array.from(filas, (f) => f ?? []) });
  }
  if (!hojas.length) throw new Error('.xlsx sin hojas legibles');
  return hojas;
}

/** Número de serie de Excel → ISO (46377 → '2026-12-21'). */
export const fechaExcel = (n: number) => new Date(Date.UTC(1899, 11, 30) + Math.round(n) * 86_400_000).toISOString().slice(0, 10);
