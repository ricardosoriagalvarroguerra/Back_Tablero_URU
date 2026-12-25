// Contrato de una tarea de ingesta: descarga un indicador (o un grupo que sale
// del mismo archivo), lo guarda en la BDR y resume. Si algo no cuadra, lanza.

import type pg from 'pg';

export type EstadoCorrida = 'ok' | 'error' | 'sin_cambios';

export interface ResultadoTarea {
  /** Filas insertadas o modificadas (0 = la base ya estaba al día). */
  filas: number;
  mensaje: string;
  /** Fecha ISO del último dato disponible. */
  dato: string;
}

export interface Tarea {
  /** Nombre en la bitácora `ingesta_corridas` (bcu_tpm, ine_ipc, …). */
  id: string;
  /** Código en la tabla `fuentes` (bcu, ine, …): varias tareas comparten fuente. */
  fuente: string;
  run(client: pg.PoolClient): Promise<ResultadoTarea>;
}
