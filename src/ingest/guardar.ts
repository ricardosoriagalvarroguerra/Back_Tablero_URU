// Escritura de la ingesta en la BDR. Reglas comunes a todas las fuentes:
//   · sólo se tocan los puntos que trae la fuente; nunca se pisa un dato más nuevo;
//   · un valor fuera del rango razonable del indicador corta la tarea (es más
//     probable que haya cambiado el formato de la página que la economía);
//   · variación, etiqueta, fecha, dato complementario y texto salen del mismo dato.

import type pg from 'pg';
import { conSigno } from './formatos.ts';

export interface Punto {
  fecha: string; // ISO
  valor: number;
  periodo: string; // etiqueta del eje: 'nov', '3T26', '23-dic'
}

/** Rango razonable de cada indicador; fuera de él la tarea falla en vez de publicar. */
const RANGO: Record<string, [number, number]> = {
  ipc_interanual: [-2, 40],
  ipc_mensual: [-5, 10],
  desempleo: [2, 25],
  salario_real: [-20, 20],
  pobreza: [2, 50],
  tpm: [0, 40],
  expectativas_inflacion: [0, 30],
  reservas: [5_000, 60_000],
  pib: [-25, 25],
  cuenta_corriente: [-15, 15],
  deuda: [20, 150],
  resultado_fiscal: [-15, 10],
  exportaciones: [300, 4_000],
};

type Tono = 'pos' | 'neg' | 'neutral';

export interface Ficha {
  /** Cómo se expresa la variación contra el dato anterior. */
  delta: { modo: 'pp' | 'pb' | 'M' | 'fijo'; dec?: number; valor?: number; etiqueta?: string };
  /** Hacia dónde es una mejora; null si no es ni buena ni mala. */
  mejora: 'sube' | 'baja' | null;
  asof: string;
  extra: { label: string; valor: string; tono: Tono } | null;
  /** Descripción del dato; reemplaza la anterior y conserva el «Contexto al …» fechado. */
  texto: string;
}

export const MARCA_CONTEXTO = 'Contexto al ';

/** Reemplaza la descripción automática y conserva el «Contexto al …» que la sigue. */
export async function guardarTexto(client: pg.PoolClient, codigo: string, texto: string): Promise<number> {
  const r = await client.query(
    `UPDATE indicadores SET definicion = $2 || COALESCE(' ' || substring(definicion FROM NULLIF(position($3 IN definicion), 0)), '')
      WHERE codigo = $1 AND split_part(definicion, ' ' || $3, 1) IS DISTINCT FROM $2`,
    [codigo, texto, MARCA_CONTEXTO],
  );
  return r.rowCount ?? 0;
}

/** Falla si el valor no es creíble para ese indicador. */
export function validar(codigo: string, v: number): number {
  const [min, max] = RANGO[codigo] ?? [-Infinity, Infinity];
  if (!Number.isFinite(v) || v < min || v > max) throw new Error(`${codigo}: ${v} está fuera del rango esperado (${min} a ${max})`);
  return v;
}

/**
 * Guarda los puntos de un indicador y, si el último es el vigente, su ficha.
 * `reemplazar`: la fuente trae la serie completa, así que dentro de la ventana
 * que cubre no quedan puntos ajenos (reservas de días anteriores, revisiones).
 */
export async function guardarSerie(
  client: pg.PoolClient,
  codigo: string,
  puntos: Punto[],
  ficha: Ficha,
  { reemplazar = false } = {},
): Promise<number> {
  if (!puntos.length) throw new Error(`${codigo}: sin datos`);
  const orden = [...puntos].sort((a, b) => a.fecha.localeCompare(b.fecha));
  for (const p of orden) validar(codigo, p.valor);
  const ultimo = orden[orden.length - 1];
  const { rows: ind } = await client.query<{ id: number; ultima: string | null }>(
    `SELECT i.id, to_char(max(o.fecha), 'YYYY-MM-DD') AS ultima
       FROM indicadores i LEFT JOIN indicador_observaciones o ON o.indicador_id = i.id
      WHERE i.codigo = $1 GROUP BY i.id`,
    [codigo],
  );
  if (!ind[0]) throw new Error(`indicador desconocido: ${codigo}`);
  const { id, ultima } = ind[0];
  let filas = 0;

  if (reemplazar && (!ultima || ultima <= ultimo.fecha)) {
    const r = await client.query(
      `DELETE FROM indicador_observaciones WHERE indicador_id = $1 AND NOT (fecha = ANY($2::date[]))`,
      [id, orden.map((p) => p.fecha)],
    );
    filas += r.rowCount ?? 0;
  }
  for (const p of orden) {
    const r = await client.query(
      `INSERT INTO indicador_observaciones AS o (indicador_id, fecha, valor, periodo) VALUES ($1, $2, round($3::numeric, 4), $4)
       ON CONFLICT (indicador_id, fecha) DO UPDATE SET valor = EXCLUDED.valor, periodo = EXCLUDED.periodo
         WHERE (o.valor, o.periodo) IS DISTINCT FROM (EXCLUDED.valor, EXCLUDED.periodo)`,
      [id, p.fecha, p.valor, p.periodo],
    );
    filas += r.rowCount ?? 0;
  }
  // la base ya tiene algo más nuevo (carga manual): la ficha es de ese dato, no de éste
  if (ultima && ultima > ultimo.fecha) return filas;

  const { rows: dos } = await client.query<{ valor: string }>(
    `SELECT valor FROM indicador_observaciones WHERE indicador_id = $1 ORDER BY fecha DESC LIMIT 2`,
    [id],
  );
  const dif = dos[1] ? Number(dos[0].valor) - Number(dos[1].valor) : 0;
  const { modo, dec = 2 } = ficha.delta;
  const variacion = modo === 'fijo' ? ficha.delta.valor ?? 0 : modo === 'pb' ? Math.round(dif * 100) : Number(dif.toFixed(dec));
  const etiqueta =
    modo === 'fijo' ? ficha.delta.etiqueta ?? ''
    : variacion === 0 ? 'sin cambio'
    : modo === 'pb' ? `${conSigno(variacion, 0)} pb`
    : modo === 'M' ? `${conSigno(variacion, 0)} M`
    : `${conSigno(variacion, dec)} pp`;
  const sentido: Tono = !ficha.mejora || variacion === 0 ? 'neutral' : variacion > 0 === (ficha.mejora === 'sube') ? 'pos' : 'neg';
  const o = await client.query(
    `UPDATE indicador_observaciones SET variacion = $3, variacion_etiqueta = $4
      WHERE indicador_id = $1 AND fecha = $2 AND (variacion, variacion_etiqueta) IS DISTINCT FROM ($3::numeric, $4)`,
    [id, ultimo.fecha, variacion, etiqueta],
  );
  const e = ficha.extra;
  const i = await client.query(
    `UPDATE indicadores SET asof = $2, sentido = $3::text::sentido_indicador, extra_label = $4, extra_valor = $5,
            extra_tono = $6::text::tono_extra
      WHERE id = $1 AND (asof, sentido::text, extra_label, extra_valor, extra_tono::text) IS DISTINCT FROM ($2, $3::text, $4, $5, $6::text)`,
    [id, ficha.asof, sentido, e?.label ?? null, e?.valor ?? null, e?.tono ?? null],
  );
  return filas + (o.rowCount ?? 0) + (i.rowCount ?? 0) + (await guardarTexto(client, codigo, ficha.texto));
}

/** Año de «2025», «2026*» o «3T26*». */
const anioDe = (periodo: string) => periodo.match(/^\d{4}/)?.[0] ?? `20${periodo.match(/T(\d\d)/)?.[1] ?? '00'}`;

/**
 * Serie anual del indicador. `anuales`: años cerrados que publica la fuente.
 * `vigente`: último dato del año en curso, que se muestra como «2026*» y se
 * explica en la nota («· 2026* = nov»).
 */
export async function guardarHistorico(
  client: pg.PoolClient,
  codigo: string,
  vigente: { periodo: string; valor: number; nota: string } | null,
  anuales: Map<string, number> = new Map(),
): Promise<number> {
  const { rows } = await client.query<{ id: number; nota: string | null; periodo: string | null; valor: string | null }>(
    `SELECT i.id, i.historico_nota AS nota, h.periodo, h.valor FROM indicadores i
       LEFT JOIN indicador_historico h ON h.indicador_id = i.id WHERE i.codigo = $1 ORDER BY h.orden`,
    [codigo],
  );
  if (!rows[0]) throw new Error(`indicador desconocido: ${codigo}`);
  const antes = rows.filter((r) => r.periodo).map((r) => ({ periodo: r.periodo!, valor: Number(r.valor) }));
  const cerrados = new Map(antes.filter((h) => /^\d{4}$/.test(h.periodo)).map((h) => [h.periodo, h.valor]));
  for (const [anio, v] of anuales) cerrados.set(anio, Number(v.toFixed(4)));
  // un «2026*» sin cierre publicado se conserva cuando el dato vigente ya es de 2027
  const abiertos = antes.filter((h) => h.periodo.endsWith('*') && !cerrados.has(anioDe(h.periodo)) && (!vigente || anioDe(h.periodo) < anioDe(vigente.periodo)));
  if (vigente) abiertos.push({ periodo: vigente.periodo, valor: Number(vigente.valor.toFixed(4)) });
  const despues = [...[...cerrados].map(([periodo, valor]) => ({ periodo, valor })), ...abiertos].sort((a, b) =>
    anioDe(a.periodo).localeCompare(anioDe(b.periodo)),
  );
  let filas = 0;
  if (JSON.stringify(antes) !== JSON.stringify(despues)) {
    await client.query('DELETE FROM indicador_historico WHERE indicador_id = $1', [rows[0].id]);
    for (const [k, h] of despues.entries())
      await client.query('INSERT INTO indicador_historico (indicador_id, orden, periodo, valor) VALUES ($1, $2, $3, $4)', [rows[0].id, k, h.periodo, h.valor]);
    filas++;
  }
  const partes = (rows[0].nota ?? '').split(' · ').filter((p) => {
    const abierto = p.match(/^(\S+\*) = /)?.[1];
    return !abierto || (abierto !== vigente?.periodo && abiertos.some((h) => h.periodo === abierto));
  });
  if (vigente) partes.push(`${vigente.periodo} = ${vigente.nota}`);
  const nota = partes.join(' · ');
  const r = await client.query('UPDATE indicadores SET historico_nota = $2 WHERE id = $1 AND historico_nota IS DISTINCT FROM $2', [rows[0].id, nota]);
  return filas + (r.rowCount ?? 0);
}

/** Escalares de un módulo; sólo pisa los campos que se pasan. */
export async function guardarMetrica(
  client: pg.PoolClient,
  modulo: string,
  clave: string,
  c: { valor?: number | null; texto?: string; asof?: string; fuente?: string },
): Promise<number> {
  const r = await client.query(
    `UPDATE metricas SET valor = CASE WHEN $3 THEN round($4::numeric, 4) ELSE valor END, valor_texto = COALESCE($5, valor_texto),
            asof = COALESCE($6, asof), fuente = COALESCE($7, fuente)
      WHERE modulo = $1 AND clave = $2
        AND (valor, valor_texto, asof, fuente) IS DISTINCT FROM
            (CASE WHEN $3 THEN round($4::numeric, 4) ELSE valor END, COALESCE($5, valor_texto), COALESCE($6, asof), COALESCE($7, fuente))`,
    [modulo, clave, c.valor !== undefined, c.valor ?? null, c.texto ?? null, c.asof ?? null, c.fuente ?? null],
  );
  if (!r.rowCount) {
    const { rows } = await client.query('SELECT 1 FROM metricas WHERE modulo = $1 AND clave = $2', [modulo, clave]);
    if (!rows.length) throw new Error(`métrica desconocida: ${modulo}.${clave}`);
  }
  return r.rowCount ?? 0;
}

/** Copia las observaciones de un indicador a la serie de un módulo (PIB, resultado fiscal). */
export async function guardarSerieModulo(client: pg.PoolClient, modulo: string, clave: string, puntos: Punto[]): Promise<number> {
  const { rows } = await client.query<{ valor: string; periodo: string | null }>(
    'SELECT valor, periodo FROM series WHERE modulo = $1 AND clave = $2 ORDER BY idx',
    [modulo, clave],
  );
  const clavePunto = (v: number, p: string | null) => `${v.toFixed(4)}|${p}`;
  if (rows.map((r) => clavePunto(Number(r.valor), r.periodo)).join() === puntos.map((p) => clavePunto(p.valor, p.periodo)).join()) return 0;
  await client.query('DELETE FROM series WHERE modulo = $1 AND clave = $2', [modulo, clave]);
  for (const [i, p] of puntos.entries())
    await client.query('INSERT INTO series (modulo, clave, idx, valor, periodo) VALUES ($1, $2, $3, $4, $5)', [modulo, clave, i, p.valor, p.periodo]);
  return puntos.length;
}

/** Últimos `n` puntos guardados de un indicador, en orden cronológico. */
export async function leerSerie(client: pg.PoolClient, codigo: string, n: number): Promise<Punto[]> {
  const { rows } = await client.query<{ fecha: string; valor: string; periodo: string | null }>(
    `SELECT to_char(o.fecha, 'YYYY-MM-DD') AS fecha, o.valor, o.periodo FROM indicador_observaciones o
       JOIN indicadores i ON i.id = o.indicador_id WHERE i.codigo = $1 ORDER BY o.fecha DESC LIMIT $2`,
    [codigo, n],
  );
  return rows.reverse().map((r) => ({ fecha: r.fecha, valor: Number(r.valor), periodo: r.periodo ?? '' }));
}

