// Ingesta diaria a horas fijas, dentro del mismo proceso de la API: no hace
// falta un servicio aparte ni un token.
//
//   INGEST_HORAS  horas UTC «HH:MM» separadas por comas (default 11:17,21:17:
//                 8:17 y 18:17 en Uruguay; la segunda toma el cierre del día y
//                 la primera recupera lo que haya faltado). «off» la desactiva.

import type { FastifyBaseLogger } from 'fastify';
import { runIngest } from './index.ts';

const HORAS_DEFAULT = '11:17,21:17';
const DIA_MS = 86_400_000;
const MINUTO_MS = 60_000;

/** «11:17,21:17» → minutos del día en orden; null si alguna hora no es válida. */
export function leerHoras(raw: string): number[] | null {
  const out = new Set<number>();
  for (const parte of raw.split(',')) {
    const m = parte.trim().match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
    if (!m) return null;
    out.add(Number(m[1]) * 60 + Number(m[2]));
  }
  return [...out].sort((a, b) => a - b);
}

/** Milisegundos desde `ahora` hasta la próxima de esas horas (siempre en el futuro). */
export function msHastaProxima(minutos: number[], ahora: number): number {
  const medianoche = Math.floor(ahora / DIA_MS) * DIA_MS;
  // un segundo de margen: un timer que se adelanta unos ms no repite la misma corrida
  const deHoy = minutos.map((m) => medianoche + m * MINUTO_MS).find((t) => t > ahora + 1000);
  return (deHoy ?? medianoche + DIA_MS + minutos[0] * MINUTO_MS) - ahora;
}

/** Deja programadas las corridas; devuelve la función que las cancela. */
export function programarIngesta(log: FastifyBaseLogger): () => void {
  const raw = process.env.INGEST_HORAS?.trim() || HORAS_DEFAULT;
  if (raw.toLowerCase() === 'off') {
    log.info('INGEST_HORAS=off: sin ingesta programada');
    return () => {};
  }
  let horas = leerHoras(raw);
  if (!horas) {
    log.warn({ INGEST_HORAS: raw }, `INGEST_HORAS no válida: se usa ${HORAS_DEFAULT}`);
    horas = leerHoras(HORAS_DEFAULT)!;
  }
  const minutos = horas;
  let timer: NodeJS.Timeout;
  const siguiente = () => {
    const ms = msHastaProxima(minutos, Date.now());
    log.info({ proxima: new Date(Date.now() + ms).toISOString() }, 'ingesta programada');
    timer = setTimeout(async () => {
      try {
        await runIngest(log);
      } catch (err) {
        log.error({ err }, 'falló la ingesta programada');
      }
      siguiente();
    }, ms);
  };
  siguiente();
  return () => clearTimeout(timer);
}
