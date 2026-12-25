// Orquestador de la ingesta: corre cada tarea en su propia transacción, deja
// constancia en `ingesta_corridas` y resume el estado de cada fuente en
// `fuente_estado`. Una tarea que falla no frena a las demás ni toca sus datos.

import type pg from 'pg';
import { pool } from '../db.ts';
import type { EstadoCorrida, ResultadoTarea, Tarea } from './tipos.ts';
import { tareaDolar } from './bcu.ts';
import { tareaBase, tareaExpectativas, tareaReservas, tareaTpm } from './bcu-monetario.ts';
import { tareaBalanza, tareaCuentaCorriente, tareaDeuda, tareaPib } from './bcu-cuentas.ts';
import { tareaEmpleo, tareaIndustria, tareaIpc, tareaPobreza, tareaSalario } from './ine.ts';
import { tareaFiscal, tareaRecaudacion } from './fiscal.ts';
import { tareaExportaciones } from './uruguayxxi.ts';
import { tareaFaena, tareaNovilloInac } from './inac.ts';
import { tareaWeo } from './imf.ts';
import { asofDia } from './util.ts';

/** En orden: el salario real necesita el IPC del mes ya guardado. */
export const TAREAS: Tarea[] = [
  tareaDolar,
  tareaTpm,
  tareaExpectativas,
  tareaReservas,
  tareaBase,
  tareaPib,
  tareaCuentaCorriente,
  tareaDeuda,
  tareaBalanza,
  tareaIpc,
  tareaSalario,
  tareaEmpleo,
  tareaIndustria,
  tareaPobreza,
  tareaFiscal,
  tareaRecaudacion,
  tareaExportaciones,
  tareaFaena,
  tareaNovilloInac,
  tareaWeo,
];

export interface ResumenCorrida extends Omit<ResultadoTarea, 'dato'> {
  tarea: string;
  fuente: string;
  estado: EstadoCorrida;
  dato?: string;
  ms: number;
}

type Log = { info: (o: unknown, m?: string) => void; warn: (o: unknown, m?: string) => void };
const consola: Log = { info: (o, m) => console.log(m ?? '', o), warn: (o, m) => console.warn(m ?? '', o) };

/** Una sola escritura a la vez aunque haya dos procesos (un deploy se superpone unos segundos). */
const CANDADO = 'SELECT pg_advisory_xact_lock(7246001)';

/** Corre todas las tareas, o sólo las de una fuente («bcu») o una puntual («bcu_tpm»). */
export async function runIngest(log: Log = consola, solo?: string): Promise<ResumenCorrida[]> {
  const resumen: ResumenCorrida[] = [];
  const tareas = TAREAS.filter((t) => !solo || t.id === solo || t.fuente === solo);
  for (const t of tareas) {
    const r = await correr(t);
    log[r.estado === 'error' ? 'warn' : 'info'](r, 'ingesta');
    resumen.push(r);
  }
  // el estado de una fuente sólo se puede afirmar si corrieron todas sus tareas
  for (const fuente of new Set(tareas.map((t) => t.fuente))) {
    const propias = resumen.filter((r) => r.fuente === fuente);
    if (propias.length === TAREAS.filter((t) => t.fuente === fuente).length) await anotarEstado(fuente, propias);
  }
  return resumen;
}

async function correr(t: Tarea): Promise<ResumenCorrida> {
  const client = await pool.connect();
  const t0 = Date.now();
  try {
    const { rows } = await client.query<{ id: number }>(`INSERT INTO ingesta_corridas (fuente, estado) VALUES ($1, 'sin_cambios') RETURNING id`, [t.id]);
    const r = await enTransaccion(client, t);
    await client.query(`UPDATE ingesta_corridas SET fin = now(), estado = $2, filas = $3, mensaje = $4 WHERE id = $1`, [rows[0].id, r.estado, r.filas, r.mensaje]);
    return { tarea: t.id, fuente: t.fuente, ...r, ms: Date.now() - t0 };
  } finally {
    client.release();
  }
}

async function enTransaccion(client: pg.PoolClient, t: Tarea): Promise<Omit<ResumenCorrida, 'tarea' | 'fuente' | 'ms'>> {
  try {
    await client.query('BEGIN');
    await client.query(CANDADO);
    const r = await t.run(client);
    await client.query('COMMIT');
    return { estado: r.filas ? 'ok' : 'sin_cambios', ...r };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    return { estado: 'error', filas: 0, mensaje: (err as Error).message.slice(0, 500) };
  }
}

/** live: entró algo nuevo · ok: todo al día · lag: falló una parte · down: falló todo. */
async function anotarEstado(fuente: string, r: ResumenCorrida[]): Promise<void> {
  const fallas = r.filter((x) => x.estado === 'error').length;
  const estado = fallas === r.length ? 'down' : fallas ? 'lag' : r.some((x) => x.estado === 'ok') ? 'live' : 'ok';
  const ultima = r.map((x) => x.dato ?? '').sort().pop();
  await pool.query(
    `INSERT INTO fuente_estado (fuente_id, estado, latencia_ms, ultima_actualizacion)
     SELECT id, $2::estado_fuente, $3, COALESCE($4, (SELECT ultima_actualizacion FROM v_fuentes_estado_actual WHERE codigo = $1))
       FROM fuentes WHERE codigo = $1`,
    [fuente, estado, r.reduce((s, x) => s + x.ms, 0), ultima ? asofDia(ultima) : null],
  );
}
