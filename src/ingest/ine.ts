// INE: IPC, salario real, mercado de trabajo, industria y pobreza. El listado de
// publicaciones ya trae la frase con las cifras de cada comunicado.

import type { Tarea } from './tipos.ts';
import { aTexto, conSigno, diaMesAnio, finDeMes, fmt, mesAnio, mesCorto, mesLargo, numero } from './formatos.ts';
import { guardarHistorico, guardarMetrica, guardarSerie, leerSerie, type Punto } from './guardar.ts';
import { mesDe, pagina, publicaciones, type Publicacion } from './portal.ts';

const LISTADO = '/instituto-nacional-estadistica/comunicacion/publicaciones';
const PAGINAS = 4; // unas 40 publicaciones: algo más de dos meses
const META = 4.5;

async function listado(): Promise<Publicacion[]> {
  const html = await Promise.all(Array.from({ length: PAGINAS }, (_, i) => pagina(`${LISTADO}?page=${i}`)));
  const l = html.flatMap(publicaciones);
  if (l.length < 20) throw new Error('el listado de publicaciones del INE cambió de formato');
  return l;
}

type Dato<T> = { fecha: string; publicada: string } & T;

const PCT = '(-?\\d{1,3},\\d{1,2})\\s?%';

/**
 * Publicaciones cuyo título coincide, de la más vieja a la más nueva, con las
 * cifras de su frase. Si la última no trae la frase esperada, corta.
 */
function comunicados<T>(lista: Publicacion[], titulo: RegExp, frase: RegExp, leer: (m: RegExpMatchArray) => T, fechaDe = (p: Publicacion) => mesDe(p.titulo)): Dato<T>[] {
  const elegidas = lista.filter((x) => titulo.test(x.titulo)).sort((a, b) => a.publicada.localeCompare(b.publicada));
  const ultima = elegidas[elegidas.length - 1];
  if (!ultima) throw new Error(`el listado del INE no trae ningún comunicado que coincida con ${titulo}`);
  const out: Dato<T>[] = [];
  for (const p of elegidas) {
    const fecha = fechaDe(p);
    const m = p.resumen.match(frase);
    if (fecha && m) out.push({ ...leer(m), fecha, publicada: p.publicada });
    else if (p === ultima) throw new Error(`«${p.titulo}» no trae las cifras con el formato conocido`);
  }
  return out;
}

const puntos = <T extends { fecha: string }>(d: T[], valor: (x: T) => number): Punto[] => d.map((x) => ({ fecha: x.fecha, valor: valor(x), periodo: mesCorto(x.fecha) }));
/** «2026*» con el último mes, o el año cerrado si ya es diciembre. */
const anual = (fecha: string, valor: number): [{ periodo: string; valor: number; nota: string } | null, Map<string, number>] =>
  fecha.slice(5, 7) === '12' ? [null, new Map([[fecha.slice(0, 4), valor]])] : [{ periodo: `${fecha.slice(0, 4)}*`, valor, nota: mesCorto(fecha) }, new Map()];

// ── IPC ────────────────────────────────────────────────────────────────

export const leerIpc = (l: Publicacion[]) =>
  comunicados(l, /^Índice de Precios del Consumo/i, new RegExp(`variación mensual de ${PCT}, acumulada en el año (?:de )?${PCT} y en los últimos 12 meses de ${PCT}`), (m) => ({
    mes: numero(m[1]),
    anio: numero(m[2]),
    doce: numero(m[3]),
  }));

export const tareaIpc: Tarea = {
  id: 'ine_ipc',
  fuente: 'ine',
  async run(client) {
    const d = leerIpc(await listado());
    const u = d[d.length - 1];
    const asof = mesAnio(u.fecha);
    const desvio = u.doce - META;
    let filas = await guardarSerie(client, 'ipc_interanual', puntos(d, (x) => x.doce), {
      delta: { modo: 'pp' },
      mejora: 'baja',
      asof,
      extra: { label: 'vs centro de la meta', valor: `${conSigno(desvio, 2)} pp`, tono: desvio > 0.25 ? 'neg' : desvio >= -0.25 ? 'pos' : 'neutral' },
      texto: `Variación del IPC en 12 meses (INE, publicado el ${diaMesAnio(u.publicada)}): ${fmt(u.doce, 2)}% en ${mesLargo(u.fecha)}. En el mes, ${fmt(u.mes, 2)}%; en el año, ${fmt(u.anio, 2)}%. La meta del BCU es 4,5%, con un rango de tolerancia de 3% a 6%.`,
    });
    const [vigente, cerrados] = anual(u.fecha, u.doce);
    filas += await guardarHistorico(client, 'ipc_interanual', vigente, cerrados);
    filas += await guardarSerie(client, 'ipc_mensual', puntos(d, (x) => x.mes), {
      delta: { modo: 'pp' },
      mejora: 'baja',
      asof,
      extra: null,
      texto: `Variación mensual del IPC (INE): ${fmt(u.mes, 2)}% en ${mesLargo(u.fecha)}; en el año acumula ${fmt(u.anio, 2)}%.`,
    });
    return { filas, mensaje: `IPC ${fmt(u.doce, 2)}% i/a, ${fmt(u.mes, 2)}% en el mes (${asof})`, dato: u.fecha };
  },
};

// ── Salario real ───────────────────────────────────────────────────────

export const tareaSalario: Tarea = {
  id: 'ine_ims',
  fuente: 'ine',
  async run(client) {
    const ims = comunicados(await listado(), /^Índice Medio de Salarios/i, new RegExp(`variación mensual de ${PCT}.*? y en los últimos 12 meses de ${PCT}`), (m) => ({ doce: numero(m[2]) }));
    // real = nominal descontado el IPC del mismo mes
    const ipc = new Map((await leerSerie(client, 'ipc_interanual', 24)).map((p) => [p.fecha, p.valor]));
    const d = ims.flatMap((x) => (ipc.has(x.fecha) ? [{ ...x, real: Number((((1 + x.doce / 100) / (1 + ipc.get(x.fecha)! / 100) - 1) * 100).toFixed(2)) }] : []));
    const u = d[d.length - 1];
    if (!u || u.fecha !== ims[ims.length - 1].fecha) throw new Error('falta el IPC del mismo mes para descontar la inflación al salario');
    const asof = mesAnio(u.fecha);
    let filas = await guardarSerie(client, 'salario_real', puntos(d, (x) => x.real), {
      delta: { modo: 'pp' },
      mejora: 'sube',
      asof,
      extra: null,
      texto: `Salario real, variación interanual: ${conSigno(u.real, 2)}% en ${mesLargo(u.fecha)}. El Índice Medio de Salarios (INE, ${diaMesAnio(u.publicada)}) subió ${fmt(u.doce, 2)}% en 12 meses y los precios ${fmt(ipc.get(u.fecha)!, 2)}%.`,
    });
    // la serie anual es de promedios: un mes suelto sólo entra como «2026*»
    filas += await guardarHistorico(client, 'salario_real', { periodo: `${u.fecha.slice(0, 4)}*`, valor: u.real, nota: `${mesCorto(u.fecha)} i/a` });
    filas += await guardarMetrica(client, 'actividad', 'social_salario_real', { valor: u.real, asof, fuente: 'INE · IMS e IPC' });
    filas += await guardarMetrica(client, 'actividad', 'social_salario_real_periodo', { texto: asof });
    return { filas, mensaje: `salario real ${conSigno(u.real, 2)}% i/a (${asof})`, dato: u.fecha };
  },
};

// ── Mercado de trabajo ─────────────────────────────────────────────────

export const tareaEmpleo: Tarea = {
  id: 'ine_ech',
  fuente: 'ine',
  async run(client) {
    const d = comunicados(
      await listado(),
      /^Actividad, Empleo y Desempleo \(ECH\)/i,
      new RegExp(`tasa de actividad se situó en ${PCT}, la tasa de empleo en ${PCT} y la tasa de desempleo en ${PCT}`),
      (m) => ({ actividad: numero(m[1]), empleo: numero(m[2]), desempleo: numero(m[3]) }),
    );
    const u = d[d.length - 1];
    const asof = mesAnio(u.fecha);
    let filas = await guardarSerie(client, 'desempleo', puntos(d, (x) => x.desempleo), {
      delta: { modo: 'pp', dec: 1 },
      mejora: 'baja',
      asof,
      extra: { label: 'empleo', valor: `${fmt(u.empleo)}%`, tono: 'neutral' },
      texto: `Tasa de desempleo (INE, Encuesta Continua de Hogares, ${diaMesAnio(u.publicada)}): ${fmt(u.desempleo)}% en ${mesLargo(u.fecha)}. La tasa de empleo fue ${fmt(u.empleo)}% y la de actividad ${fmt(u.actividad)}%.`,
    });
    filas += await guardarHistorico(client, 'desempleo', { periodo: `${u.fecha.slice(0, 4)}*`, valor: u.desempleo, nota: mesCorto(u.fecha) });
    const fuente = 'INE · ECH';
    filas += await guardarMetrica(client, 'actividad', 'social_desempleo', { valor: u.desempleo, asof, fuente });
    filas += await guardarMetrica(client, 'actividad', 'social_empleo', { valor: u.empleo, asof, fuente });
    filas += await guardarMetrica(client, 'actividad', 'social_desempleo_periodo', { texto: asof });
    return { filas, mensaje: `desempleo ${fmt(u.desempleo)}%, empleo ${fmt(u.empleo)}% (${asof})`, dato: u.fecha };
  },
};

// ── Industria ──────────────────────────────────────────────────────────

/** Mes del informe de industria; si el título lo omite, dos meses antes de publicado (así sale siempre). */
export const mesIndustria = (p: Publicacion): string => {
  const [a, m] = p.publicada.split('-').map(Number);
  return mesDe(p.titulo) ?? finDeMes(a, m - 2);
};

export const tareaIndustria: Tarea = {
  id: 'ine_industria',
  fuente: 'ine',
  async run(client) {
    const d = comunicados(await listado(), /^Índice de Volumen Físico de la Industria/i, new RegExp(`IVFIM registra una variación de ${PCT} con respecto a igual mes`), (m) => ({ ia: numero(m[1]) }), mesIndustria);
    const u = d[d.length - 1];
    if (Math.abs(u.ia) > 60) throw new Error(`variación de la industria no creíble: ${u.ia}`);
    const asof = mesAnio(u.fecha);
    const { rows } = await client.query<{ asof: string | null }>(`SELECT asof FROM metricas WHERE modulo = 'actividad' AND clave = 'industria_var_interanual'`);
    if (rows[0]?.asof === asof) {
      const filas = await guardarMetrica(client, 'actividad', 'industria_var_interanual', { valor: u.ia });
      return { filas, mensaje: `industria ${conSigno(u.ia)}% i/a (${asof})`, dato: u.fecha };
    }
    let filas = await guardarMetrica(client, 'actividad', 'industria_var_interanual', { valor: u.ia, asof, fuente: 'INE · IVFIM' });
    // el comunicado no da la variación mensual: la del mes anterior no se arrastra
    filas += await guardarMetrica(client, 'actividad', 'industria_var_mensual', { valor: null, asof, fuente: 'INE · IVFIM' });
    return { filas, mensaje: `industria ${conSigno(u.ia)}% i/a (${asof})`, dato: u.fecha };
  },
};

// ── Pobreza ────────────────────────────────────────────────────────────

const RUTA_POBREZA = `${LISTADO}/estimacion-pobreza-metodo-del-ingreso`;

const personasPobres = (html: string) => {
  const t = aTexto(html);
  const leer = (...frases: string[]) => frases.map((f) => t.match(new RegExp(`${f} ${PCT}`))?.[1]).find(Boolean);
  // redacción de los informes semestrales · redacción del anual de 2025
  const personas = leer('total de personas bajo la LP se ubicó en', 'incidencia de la pobreza en las personas se estimó en');
  const hogares = leer('total de hogares bajo la línea de pobreza \\(LP\\) se ubicó en', 'En el caso de los hogares, la proporción bajo la línea de pobreza se ubicó en');
  if (!personas || !hogares) throw new Error('el informe de pobreza no trae las cifras con el formato conocido');
  return { personas: numero(personas), hogares: numero(hogares) };
};

/**
 * La pobreza sale dos veces por año y el listado sólo cubre dos meses: se prueba
 * la dirección del informe que toca (semestre o año) y un 404 es «todavía no».
 */
async function informePobreza(sufijo: string): Promise<ReturnType<typeof personasPobres> | null> {
  try {
    return personasPobres(await pagina(`${RUTA_POBREZA}-${sufijo}`));
  } catch (err) {
    if (/HTTP 404/.test((err as Error).message)) return null;
    throw err;
  }
}

export const tareaPobreza: Tarea = {
  id: 'ine_pobreza',
  fuente: 'ine',
  async run(client) {
    const hoy = new Date();
    const anio = hoy.getUTCFullYear();
    // último primer semestre publicable: el de este año recién desde julio
    const s = hoy.getUTCMonth() >= 6 ? anio : anio - 1;
    const [actual, previo, cerrado] = await Promise.all([
      informePobreza(`primer-semestre-${s}`),
      informePobreza(`primer-semestre-${s - 1}`),
      informePobreza(`ano-${anio - 1}`),
    ]);
    const u = actual ? { ...actual, anio: s } : previo ? { ...previo, anio: s - 1 } : null;
    if (!u) throw new Error('no se encontró el último informe semestral de pobreza');
    const p: Punto[] = [];
    if (actual && previo) p.push({ fecha: finDeMes(s - 1, 6), valor: previo.personas, periodo: `1S${String(s - 1).slice(2)}` });
    p.push({ fecha: finDeMes(u.anio, 6), valor: u.personas, periodo: `1S${String(u.anio).slice(2)}` });
    const asof = `1S ${u.anio}`;
    let filas = await guardarSerie(client, 'pobreza', p, {
      delta: { modo: 'pp', dec: 1 },
      mejora: 'baja',
      asof,
      extra: { label: 'hogares', valor: `${fmt(u.hogares)}%`, tono: 'neutral' },
      texto: `Personas bajo la línea de pobreza (INE, método del ingreso): ${fmt(u.personas)}% en el primer semestre de ${u.anio}` + (actual && previo ? `, frente a ${fmt(previo.personas)}% un año antes` : '') + `. En hogares, ${fmt(u.hogares)}%.`,
    });
    const cerrados = new Map(cerrado ? [[String(anio - 1), cerrado.personas]] : []);
    filas += await guardarHistorico(client, 'pobreza', cerrados.has(String(u.anio)) ? null : { periodo: `${u.anio}*`, valor: u.personas, nota: '1S' }, cerrados);
    filas += await guardarMetrica(client, 'actividad', 'social_pobreza', { valor: u.personas, asof, fuente: 'INE · ECH' });
    filas += await guardarMetrica(client, 'actividad', 'social_pobreza_periodo', { texto: asof });
    return { filas, mensaje: `pobreza ${fmt(u.personas)}% (${asof})`, dato: finDeMes(u.anio, 6) };
  },
};
