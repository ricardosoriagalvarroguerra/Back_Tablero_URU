// INAC: faena semanal de vacunos y precio promedio del novillo. El indicador
// «Novillo» del tablero es el de la ACG (referencia, no promedio): el de INAC va
// como un precio aparte para no mezclar dos mediciones en la misma serie.

import type { Tarea } from './tipos.ts';
import { fechaExcel, fmt, leerXlsx, mesCorto, numero, textoPdf } from './formatos.ts';
import { guardarMetrica } from './guardar.ts';
import { fetchBytes } from './red.ts';
import { etiquetaDia } from './util.ts';

const ARCHIVOS = 'https://www.inac.uy/innovaportal/file';
const DIA_MS = 86_400_000;

// ── Faena ──────────────────────────────────────────────────────────────

export interface Semana {
  desde: string;
  hasta: string;
  total: number;
}

/** Hoja de bovinos: desde · hasta · categorías · total. */
export function parseFaena(bytes: Uint8Array): Semana[] {
  const hoja = leerXlsx(bytes).find((h) => /bovino/i.test(h.nombre) && !/ovinos$/i.test(h.nombre.replace(/bovinos/i, '')));
  if (!hoja) throw new Error('la planilla de faena ya no trae la hoja de bovinos');
  const col = hoja.filas.map((f) => f.findIndex((c) => typeof c === 'string' && /^total/i.test(c.trim()))).find((i) => i >= 0);
  if (col == null) throw new Error('la planilla de faena ya no trae la columna «Total»');
  const out: Semana[] = [];
  for (const f of hoja.filas) {
    const fechas = f.filter((c): c is number => typeof c === 'number' && c > 40_000 && c < 70_000).slice(0, 2);
    const total = f[col];
    if (fechas.length === 2 && fechas[1] - fechas[0] === 6 && typeof total === 'number' && total > 0) out.push({ desde: fechaExcel(fechas[0]), hasta: fechaExcel(fechas[1]), total });
  }
  return out.sort((a, b) => a.hasta.localeCompare(b.hasta));
}

export const tareaFaena: Tarea = {
  id: 'inac_faena',
  fuente: 'inac',
  async run(client) {
    const s = parseFaena(await fetchBytes(`${ARCHIVOS}/11998/1/evolucion-semanal-de-faena.xlsx`));
    const u = s[s.length - 1];
    if (!u || u.total < 1_000 || u.total > 90_000) throw new Error('la planilla de faena no trae una semana creíble');
    // acumulado contra las mismas semanas del año pasado (364 días antes)
    const anio = u.hasta.slice(0, 4);
    const delAnio = s.filter((x) => x.desde.startsWith(anio)); // como lo acumula INAC
    const acumulado = delAnio.reduce((a, x) => a + x.total, 0);
    const porFecha = new Map(s.map((x) => [x.hasta, x.total]));
    const previas = delAnio.map((x) => porFecha.get(new Date(Date.parse(x.hasta) - 364 * DIA_MS).toISOString().slice(0, 10)));
    const completa = previas.every((v) => v != null) && delAnio.length >= 4;
    const ia = completa ? (acumulado / previas.reduce((a: number, v) => a + v!, 0) - 1) * 100 : null;
    const periodo =
      `sem al ${Number(u.hasta.slice(8))}-${mesCorto(u.hasta)}: ${fmt(u.total, 0)} cab; acum. ${anio} ${fmt(acumulado / 1e6, 2)} M` +
      (ia != null ? ` (${ia > 0 ? '+' : ''}${fmt(ia)}% i/a)` : '');
    let filas = await guardarMetrica(client, 'agro', 'faena', { valor: Number((u.total / 1000).toFixed(1)) });
    filas += await guardarMetrica(client, 'agro', 'faena_periodo', { texto: periodo });
    return { filas, mensaje: `faena ${fmt(u.total, 0)} cabezas (semana al ${u.hasta})`, dato: u.hasta };
  },
};

// ── Novillo, promedio INAC ─────────────────────────────────────────────

export function parseHacienda(texto: string): { desde: string; hasta: string; precio: number; previo: number; varPct: number } {
  const p = texto.match(/Novillo en 4ta bza\. (\d,\d{3}) (\d,\d{3}) (-?\d{1,2},\d)/);
  const s = texto.match(/Semana actual: del (\d\d)\/(\d\d)\/(20\d\d) al (\d\d)\/(\d\d)\/(20\d\d)/);
  if (!p || !s) throw new Error('el informe de precios de INAC no trae el novillo con el formato conocido');
  const x = { desde: `${s[3]}-${s[2]}-${s[1]}`, hasta: `${s[6]}-${s[5]}-${s[4]}`, precio: numero(p[1]), previo: numero(p[2]), varPct: numero(p[3]) };
  if (x.precio < 1 || x.precio > 12 || Math.abs((x.precio / x.previo - 1) * 100 - x.varPct) > 0.15) throw new Error('el precio del novillo de INAC no cierra con su variación');
  return x;
}

export const tareaNovilloInac: Tarea = {
  id: 'inac_novillo',
  fuente: 'inac',
  async run(client) {
    const x = parseHacienda(await textoPdf(await fetchBytes(`${ARCHIVOS}/17274/1/precios-de-hacienda-bovina-y-ovina.pdf`)));
    const asof = `sem al ${etiquetaDia(x.hasta)}`;
    const nota = `Promedio de negocios en 4ª balanza; ${x.varPct > 0 ? '+' : ''}${fmt(x.varPct)}% en la semana`;
    const r = await client.query(
      `UPDATE commodities SET valor = $1, asof = $2, nota = $3 WHERE codigo = 'novillo_inac' AND (valor, asof, nota) IS DISTINCT FROM ($1::numeric, $2, $3)`,
      [x.precio, asof, nota],
    );
    const { rows } = await client.query(`SELECT 1 FROM commodities WHERE codigo = 'novillo_inac'`);
    if (!rows.length) throw new Error('falta la fila novillo_inac en commodities (actualizar el seed)');
    return { filas: r.rowCount ?? 0, mensaje: `novillo INAC US$${fmt(x.precio, 3)}/kg (${asof})`, dato: x.hasta };
  },
};
