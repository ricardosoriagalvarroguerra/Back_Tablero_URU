// `npm run ingest [fuente|tarea]` — corre la ingesta y termina.

import { pool } from '../db.ts';
import { TAREAS, runIngest } from './index.ts';

const resumen = await runIngest(undefined, process.argv[2]);
await pool.end();
if (!resumen.length) console.error(`no hay ninguna tarea «${process.argv[2]}»; opciones: ${TAREAS.map((t) => t.id).join(', ')}`);
console.table(resumen.map(({ tarea, estado, filas, ms, mensaje }) => ({ tarea, estado, filas, ms, mensaje })));
process.exit(!resumen.length || resumen.some((r) => r.estado === 'error') ? 1 : 0);
