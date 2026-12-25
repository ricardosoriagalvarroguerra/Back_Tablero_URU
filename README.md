# API · Tablero Inteligente URU

Backend **Fastify + TypeScript + `pg`** que sirve los módulos del tablero desde la
BDR PostgreSQL `uruguay`.

- Sin paso de build: Node ≥ 22 ejecuta TypeScript directamente (type-stripping).
- Cada endpoint devuelve JSON ya con la forma que consumen los componentes React
  (ver `../src/api.ts`).

## Correr

```bash
cd server
npm install
cp .env.example .env        # ajustar DATABASE_URL si hace falta
npm run dev                 # http://localhost:5174 (con --watch)
npm run typecheck
npm test                    # lectores de la ingesta contra textos reales de cada fuente
```

Requiere la BDR creada y poblada (el esquema/seed `db/` vive en el repo del
frontend, **Front_Tablero_URU**).

## Aprovisionamiento automático de la BDR

Al arrancar, la API compara el hash de `db/schema.sql` + `db/seed.sql` con la tabla
`seed_meta`. Si cambió (o la base está vacía), aplica schema + seed **en una sola
transacción** con advisory lock; si algo falla hace ROLLBACK y sigue sirviendo los datos
anteriores. `GET /api/health` informa la versión cargada (`seed.version`).

- `db/` se copia desde el repo **Front_Tablero_URU** (fuente de verdad): `npm run sync:db`.
- Para desactivarlo: `DB_AUTO_SEED=false`.
- La base del tablero se deriva íntegramente del seed: reaplicarlo reemplaza todo su contenido.

## Ingesta automática

`src/ingest/` lee las publicaciones oficiales sin claves ni servicios intermedios. Cada tarea corre en su
propia transacción, deja constancia en `ingesta_corridas` y resume el estado de su fuente en `fuente_estado`.

| Tarea | Qué trae | De dónde | Frecuencia del dato |
|---|---|---|---|
| `bcu_dolar` | dólar interbancario, máximo del año y serie anual | BCU, web service de cotizaciones | diaria |
| `bcu_tpm` | tasa de política: cada decisión del COPOM | BCU, comunicados del COPOM | por reunión |
| `bcu_expectativas` | inflación esperada a 12 y 24 meses (mediana de analistas) | BCU, CSV de la encuesta | mensual |
| `bcu_reservas` | activos de reserva: cierre de mes, último día y récord | BCU, CSV diario | diaria |
| `bcu_base` | base monetaria | BCU, CSV diario | diaria |
| `bcu_pib` | PIB interanual, trimestral y anual, y 10 sectores | BCU, planillas de cuentas nacionales | trimestral |
| `bcu_cuenta_corriente` | saldo de 12 meses y % del PIB | BCU, planillas de balanza de pagos y PIB | trimestral |
| `bcu_deuda` | deuda bruta y neta del sector público, moneda y serie anual | BCU, informe de finanzas públicas | trimestral |
| `bcu_balanza` | exportaciones, importaciones y saldo de bienes | BCU, informe mensual de comercio (PDF) | mensual |
| `ine_ipc` | IPC mensual, acumulado e interanual | INE, listado de publicaciones | mensual |
| `ine_ims` | salario real (IMS descontado el IPC del mismo mes) | INE | mensual |
| `ine_ech` | desempleo, empleo y actividad | INE | mensual |
| `ine_industria` | producción industrial (IVFIM) | INE | mensual |
| `ine_pobreza` | pobreza en personas y hogares | INE | semestral |
| `mef_resultado` | resultado del SPG y GC-BPS, intereses y primario | MEF, comunicado mensual | mensual |
| `dgi_recaudacion` | recaudación bruta, variación real | DGI, informe mensual | mensual |
| `uxxi_exportaciones` | exportaciones de bienes del mes y del año | Uruguay XXI, informe mensual (PDF) | mensual |
| `inac_faena` | faena semanal y acumulada | INAC, planilla de faena | semanal |
| `inac_novillo` | precio promedio del novillo en 4ª balanza | INAC, precios de hacienda (PDF) | semanal |
| `imf_weo` | comparación regional 2015–2027, 9 países | FMI, API del WEO | abril y octubre |

- **Todos los días** a las 11:17 y 21:17 UTC (8:17 y 18:17 en Uruguay), dentro del mismo proceso de la API
  (`programar.ts`), y una vez al arrancar, después del seed. `INGEST_HORAS` cambia las horas (`off` la apaga);
  `INGEST_ON_BOOT=false` evita la del arranque. La corrida completa tarda unos 35 segundos.
- `npm run ingest [fuente|tarea]` corre todo, una fuente (`bcu`) o una tarea (`bcu_tpm`).
- `POST /api/ingesta[?fuente=bcu_tpm]` con `Authorization: Bearer $INGEST_TOKEN` (503 si no hay token
  configurado, 401 si no coincide). `GET /api/ingesta` lista las últimas corridas.

**Qué pasa si algo falla.** Una tarea con error no frena a las demás ni toca sus datos: el tablero conserva el
último valor bueno con su fecha, y la corrida siguiente vuelve a probar. La fuente queda como `lag` (falló una
parte) o `down` (falló todo). Un lector falla, en vez de adivinar, cuando cambia la redacción, cuando las
cuentas del informe no cierran o cuando el valor cae fuera del rango razonable del indicador (`guardar.ts`).

**Textos.** La descripción de cada indicador se reescribe con el dato; lo que sigue a «Contexto al …» es
redacción humana con su fecha y la ingesta lo conserva.

**Certificado del BCU.** `www.bcu.gub.uy` no envía los certificados intermedios. `red.ts` completa la cadena con
`certs/bcu-intermedios.pem`; la verificación TLS sigue siempre activa. Si el BCU cambia de emisor, hay que
renovar ese archivo.

**No se automatiza** por falta de una publicación abierta y estable: riesgo país (EMBI/UBI), calificaciones, bonos,
novillo de la ACG, precios internacionales (soja, trigo, leche en polvo, celulosa, arroz), energía y combustibles,
turismo, destinos de exportación, incidencia del IPC por rubro, deuda neta de GC-BPS, proyecciones, noticias,
agenda y análisis. Esos datos salen del seed.

## Endpoints v0.9

| Ruta | Devuelve |
|---|---|
| `GET /api/region` | `{ vintage, paises, indicadores, datos: { [indicador]: { [iso]: [{anio, valor, proyeccion}] } } }` |
| `GET /api/alertas` | `[{ id, nivel: 'alta'|'media'|'info', titulo, detalle, indicador, valor, umbral }]` (reglas en `src/alertas.ts`) |
| `GET /api/indicadores` | además: `fecha` (ISO del último dato) y `periodicidad` (frescura, `src/frescura.ts`) |

## Despliegue en Railway

Railway autodetecta el proyecto Node y corre `npm start`
(`node --env-file-if-exists=.env src/index.ts`). Variables de entorno a setear en
el servicio:

| Variable | Valor |
|---|---|
| `DATABASE_URL` | referencia a la BDR PostgreSQL de Railway (usar la URL **interna** `postgres.railway.internal`; para conexión pública/SSL agregar `?sslmode=require`) |
| `PORT` | lo inyecta Railway automáticamente (el server escucha en `process.env.PORT`) |
| `HOST` | `0.0.0.0` (default) |
| `DB_AUTO_SEED` | opcional; `false` desactiva el auto-aprovisionamiento |
| `INGEST_TOKEN` | secreto para `POST /api/ingesta` (sin él, el endpoint queda deshabilitado) |
| `INGEST_ON_BOOT` | opcional; `false` evita la ingesta al arrancar |
| `INGEST_HORAS` | opcional; horas UTC de la ingesta diaria, `HH:MM` separadas por comas (default `11:17,21:17`; `off` la apaga) |
| `BCU_MONEDA` / `BCU_GRUPO` | opcionales (default `2225` / `0`) |
| `CORS_ORIGIN` | URL pública del frontend (p.ej. `https://front-tablero-uru.up.railway.app`) |

> **No commitear** credenciales: `.env` está en `.gitignore`; en Railway se cargan
> como variables del servicio.

## Endpoints

| Método y ruta | Módulo | Devuelve |
|---|---|---|
| `GET /api/health` | — | ping a la BDR |
| `GET /api/indicadores` | A | KPIs (valor, delta, extra, spark de 12 observaciones + `periodos`; 40 en las diarias; `fechas` reales en diarias, semanales y series con huecos) |
| `GET /api/indicadores/:codigo` | A | + serie histórica completa |
| `GET /api/agro` | AG | productos del complejo, novillo, faena, destinos |
| `GET /api/mercados` | C | UBI, bonos (USD/UYU/UI), SSLB, grado inversor, ratings |
| `GET /api/actividad` | AC | PIB, industria, IPC, departamentos, social |
| `GET /api/energia` | EN | matriz renovable, exportación, combustibles, H2 |
| `GET /api/externo` | EX | balanza, destinos, turismo, IED, deuda, commodities |
| `GET /api/fiscal` | F$ | resultado global/primario, intereses, regla fiscal, deuda (bruta, neta y la del ancla), recaudación, TPM, reservas, expectativas |
| `GET /api/noticias?tag=` | D | feed (filtrable) |
| `GET /api/noticias/:codigo` | D | cuerpo + términos + vínculos |
| `GET /api/eventos` | E | calendario próximos 30 días |
| `GET /api/fuentes` | F | estado/latencia de cada fuente |
| `GET /api/search?q=` | — | búsqueda full-text (noticias) + ILIKE (indicadores) |
| `GET /api/analisis` | Z | capa analítica vigente (tesis, semáforo, proyecciones, escenarios, riesgos, lecturas) |

## Estructura

```
server/src/
├── index.ts        # bootstrap Fastify + CORS + health + registro de rutas
├── env.ts          # config desde entorno
├── db.ts           # pool pg + helpers query/one
├── repo.ts         # acceso a los almacenes genéricos metricas/series
├── format.ts       # helpers de formato
└── routes/         # un archivo por módulo (agro, mercados, actividad,
                    #   energia, externo, fiscal, indicadores, noticias,
                    #   eventos, fuentes, analisis) + search
```

El frontend ([`../src/useDashboardData.ts`](../src/useDashboardData.ts)) cae a los
datos embebidos si la API está caída; el footer indica el origen.
