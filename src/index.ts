// Tablero Inteligente URU — API (Fastify + pg).
// Sirve los módulos del tablero desde las tablas/vistas de la BDR PostgreSQL `uruguay`.

import Fastify from 'fastify';
import cors from '@fastify/cors';
import { config } from './env.ts';
import { pool, one } from './db.ts';
import { registerIndicadores } from './routes/indicadores.ts';
import { registerAgro } from './routes/agro.ts';
import { registerMercados } from './routes/mercados.ts';
import { registerActividad } from './routes/actividad.ts';
import { registerEnergia } from './routes/energia.ts';
import { registerExterno } from './routes/externo.ts';
import { registerFiscal } from './routes/fiscal.ts';
import { registerNoticias } from './routes/noticias.ts';
import { registerEventos } from './routes/eventos.ts';
import { registerFuentes } from './routes/fuentes.ts';
import { registerSearch } from './routes/search.ts';
import { registerAnalisis } from './routes/analisis.ts';
import { ensureSeed } from './bootstrap.ts';
import { registerIngesta } from './routes/ingesta.ts';
import { registerRegion } from './routes/region.ts';
import { registerAlertas } from './routes/alertas.ts';
import { runIngest } from './ingest/index.ts';
import { programarIngesta } from './ingest/programar.ts';

const app = Fastify({ logger: true });

await app.register(cors, { origin: config.corsOrigin });

app.get('/api/health', async () => {
  const row = await one<{ now: string }>('SELECT now() AS now');
  // versión del seed cargado (la escribe src/bootstrap.ts al aplicar schema + seed)
  const seed = await one<{ version: string; aplicado_en: string }>(
    'SELECT version, aplicado_en FROM seed_meta ORDER BY aplicado_en DESC LIMIT 1',
  ).catch(() => null);
  return { ok: true, db: row != null, time: row?.now, seed: seed ?? null };
});

registerIndicadores(app);
registerAgro(app);
registerMercados(app);
registerActividad(app);
registerEnergia(app);
registerExterno(app);
registerFiscal(app);
registerNoticias(app);
registerEventos(app);
registerFuentes(app);
registerSearch(app);
registerAnalisis(app);
registerIngesta(app);
registerRegion(app);
registerAlertas(app);

let cancelarIngesta = () => {};
const shutdown = async () => {
  cancelarIngesta();
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// Aplica schema + seed si la versión empaquetada cambió (ver src/bootstrap.ts).
try {
  await ensureSeed(app.log);
} catch (err) {
  app.log.error({ err }, 'no se pudo verificar el seed (¿BDR caída?); se sirve igual');
}

try {
  await app.listen({ port: config.port, host: config.host });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}

// Ingesta al arrancar (en segundo plano, después del seed): el seed reescribe la
// base y la ingesta repone lo más nuevo. INGEST_ON_BOOT=false la desactiva.
if (process.env.INGEST_ON_BOOT !== 'false') {
  runIngest(app.log).catch((err) => app.log.error({ err }, 'falló la ingesta al arrancar'));
}
// Y todos los días a las horas de INGEST_HORAS.
cancelarIngesta = programarIngesta(app.log);
