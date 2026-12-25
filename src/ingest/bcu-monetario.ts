// BCU, sitio institucional: tasa de política, encuesta de expectativas, activos
// de reserva y base monetaria. Todo sale de páginas y archivos de dirección fija.

import type { Tarea } from './tipos.ts';
import { MES_RE, aTexto, conSigno, diaMesAnio, dosDig, fmt, mesAnio, mesCorto, mesLargo, mesNumero, numero } from './formatos.ts';
import { guardarHistorico, guardarMetrica, guardarSerie, validar, type Punto } from './guardar.ts';
import { textoBcu } from './red.ts';

const META = 4.5;

// ── Tasa de política monetaria ─────────────────────────────────────────

export interface Decision {
  fecha: string;
  tasa: number;
}

/** Comunicados del COPOM: «23 de diciembre de 2026 El BCU incrementa la Tasa … a 6,25% Comunicado…». */
export function parseDecisiones(html: string): Decision[] {
  const out: Decision[] = [];
  const re = new RegExp(`(\\d{1,2}) de ${MES_RE} de (20\\d\\d) ((?:(?!\\d{1,2} de [a-z]+ de 20).){10,260}?) Comunicado del Comité`, 'gi');
  for (const m of aTexto(html).matchAll(re)) {
    // la tasa es el último porcentaje del título («en 25 puntos básicos hasta 6%»); sin la meta de inflación
    const tasas = [...m[4].replace(/(?:a la )?meta de \d+(?:,\d+)?%/gi, '').matchAll(/(\d{1,2}(?:,\d{1,2})?)\s?%/g)];
    if (tasas.length) out.push({ fecha: `${m[3]}-${dosDig(mesNumero(m[2])!)}-${dosDig(Number(m[1]))}`, tasa: numero(tasas[tasas.length - 1][1]) });
  }
  return out.sort((a, b) => a.fecha.localeCompare(b.fecha));
}

const etiquetaDecision = (iso: string) => `${Number(iso.slice(8))}-${mesCorto(iso)}`;

export const tareaTpm: Tarea = {
  id: 'bcu_tpm',
  fuente: 'bcu',
  async run(client) {
    const todas = parseDecisiones(await textoBcu('/Politica-Economica-y-Mercados/Paginas/Copom.aspx'));
    const d = todas.slice(-8);
    const [previa, ultima] = d.slice(-2);
    if (!previa || !ultima) throw new Error('la página del COPOM no trae decisiones con fecha y tasa');
    const cambio = Math.round((ultima.tasa - previa.tasa) * 100);
    if (Math.abs(cambio) > 300) throw new Error(`cambio de tasa no creíble: ${previa.tasa} → ${ultima.tasa}`);
    // tasa vigente un año antes de la última decisión
    const limite = `${Number(ultima.fecha.slice(0, 4)) - 1}${ultima.fecha.slice(4)}`;
    const hace1 = todas.filter((x) => x.fecha <= limite).pop();
    const fuente = 'BCU';
    const accion = cambio > 0 ? `la subió ${cambio} pb` : cambio < 0 ? `la bajó ${-cambio} pb` : 'la mantuvo';
    let filas = await guardarSerie(
      client,
      'tpm',
      d.map((x) => ({ fecha: x.fecha, valor: x.tasa, periodo: etiquetaDecision(x.fecha) })),
      {
        delta: { modo: 'fijo', valor: cambio / 100, etiqueta: cambio ? `${conSigno(cambio, 0)} pb` : 'mantuvo' },
        mejora: null,
        asof: etiquetaDecision(ultima.fecha).replace('-', ' '),
        extra: hace1 ? { label: 'vs. un año antes', valor: `${conSigno(ultima.tasa - hace1.tasa, 2)} pp`, tono: 'neutral' } : null,
        texto: `Tasa de Política Monetaria (BCU): ${fmt(ultima.tasa, 2)}% desde el ${diaMesAnio(ultima.fecha)}, cuando el COPOM ${accion}. La decisión anterior, del ${diaMesAnio(previa.fecha)}, la había dejado en ${fmt(previa.tasa, 2)}%.`,
      },
      { reemplazar: true },
    );
    // tasa al cierre de cada año, sólo donde el listado cubre diciembre
    const cierres = new Map(todas.filter((x) => x.fecha.slice(5, 7) === '12').map((x) => [x.fecha.slice(0, 4), x.tasa]));
    const anio = ultima.fecha.slice(0, 4);
    filas += await guardarHistorico(client, 'tpm', cierres.has(anio) ? null : { periodo: `${anio}*`, valor: ultima.tasa, nota: etiquetaDecision(ultima.fecha) }, cierres);
    filas += await guardarMetrica(client, 'fiscal', 'tasa_valor', { valor: ultima.tasa, asof: `COPOM ${diaMesAnio(ultima.fecha)}`, fuente });
    return { filas, mensaje: `TPM ${ultima.tasa}% (${ultima.fecha})`, dato: ultima.fecha };
  },
};

// ── Encuesta de expectativas de inflación ──────────────────────────────

const RUTA_EXPECTATIVAS = '/Politica-Economica-y-Mercados/Expectativas%20para%20la%20inflacin%20y%20la%20economa/IEES05I2.csv';

type Encuesta = { fecha: string; m12: number | null; m24: number; cierre: number | null };

/** Una fila por mes; la encuesta sale a mediados de mes y así se fecha. */
export function parseEncuesta(csv: string): Encuesta[] {
  const [cab, ...filas] = csv.replace(/^\ufeff/, '').trim().split(/\r?\n/);
  const col = Object.fromEntries(cab.split(',').map((c, i) => [c.trim(), i]));
  for (const c of ['fecha', 'infla_12m_median', 'infla_24m_median', 'infla_t_median']) if (col[c] == null) throw new Error(`la encuesta ya no trae la columna ${c}`);
  return filas.flatMap((l) => {
    const v = l.split(',');
    const n = (c: string) => (v[col[c]]?.trim() ? Number(v[col[c]]) : null);
    const m24 = n('infla_24m_median');
    const [a, m] = v[col.fecha].split('-').map(Number);
    return m24 == null || !a || !m ? [] : [{ fecha: `${a}-${dosDig(m)}-15`, m12: n('infla_12m_median'), m24, cierre: n('infla_t_median') }];
  });
}

export const tareaExpectativas: Tarea = {
  id: 'bcu_expectativas',
  fuente: 'bcu',
  async run(client) {
    const serie = parseEncuesta(await textoBcu(RUTA_EXPECTATIVAS)).slice(-9);
    const u = serie[serie.length - 1];
    if (!u) throw new Error('la encuesta no trae respuestas a 24 meses');
    const r2 = (v: number) => Math.round((v + 1e-9) * 100) / 100;
    const asof = mesAnio(u.fecha);
    const fuente = 'BCU · encuesta de expectativas (mediana de analistas)';
    let filas = await guardarSerie(
      client,
      'expectativas_inflacion',
      serie.map((x) => ({ fecha: x.fecha, valor: r2(x.m24), periodo: mesCorto(x.fecha) })),
      {
        delta: { modo: 'pp' },
        mejora: null,
        asof,
        extra: { label: 'vs centro de la meta', valor: `${conSigno(r2(u.m24) - META, 2)} pp`, tono: Math.abs(u.m24 - META) <= 0.25 ? 'pos' : 'neg' },
        texto:
          `Inflación esperada a 24 meses, el horizonte de política (BCU, mediana de los analistas): ${fmt(r2(u.m24), 2)}% en la encuesta de ${mesLargo(u.fecha)}.` +
          (u.m12 != null ? ` A 12 meses esperan ${fmt(r2(u.m12), 2)}%` : '') +
          (u.m12 != null && u.cierre != null ? ` y para el cierre de ${u.fecha.slice(0, 4)}, ${fmt(r2(u.cierre), 2)}%.` : u.m12 != null ? '.' : ''),
      },
      { reemplazar: true },
    );
    if (u.m12 != null) filas += await guardarMetrica(client, 'fiscal', 'expect_12m', { valor: validar('expectativas_inflacion', r2(u.m12)), asof, fuente });
    filas += await guardarMetrica(client, 'fiscal', 'expect_24m', { valor: r2(u.m24), asof, fuente });
    return { filas, mensaje: `24 meses ${r2(u.m24)}% (${asof})`, dato: u.fecha };
  },
};

// ── Series diarias en CSV: reservas y base monetaria ───────────────────

/** Líneas «;;23-dic-26;18.527;…» → {fecha, valor} de la primera columna numérica. */
export function parseCsvDiario(csv: string): { fecha: string; valor: number }[] {
  const out: { fecha: string; valor: number }[] = [];
  for (const m of csv.matchAll(/^;*(\d{1,2})-([a-z]{3})\.?-(\d{2});(-?[\d.]+(?:,\d+)?);/gim)) {
    const mes = mesNumero(m[2]);
    if (mes) out.push({ fecha: `20${m[3]}-${dosDig(mes)}-${dosDig(Number(m[1]))}`, valor: numero(m[4]) });
  }
  return out.sort((a, b) => a.fecha.localeCompare(b.fecha));
}

/** Último dato de cada mes. */
const cierresDeMes = (d: { fecha: string; valor: number }[]) => [...new Map(d.map((x) => [x.fecha.slice(0, 7), x])).values()];

export const tareaReservas: Tarea = {
  id: 'bcu_reservas',
  fuente: 'bcu',
  async run(client) {
    const datos = parseCsvDiario(await textoBcu('/Estadisticas-e-Indicadores/MonedayCredito/Activos-de-Reserva/reservas.csv'));
    if (datos.length < 250) throw new Error('la planilla de reservas no trae datos diarios');
    const u = datos[datos.length - 1];
    const meses = cierresDeMes(datos);
    const previo = meses[meses.length - 2];
    // un mes ya cerrado se rotula con el mes; el mes en curso, con el día
    const puntos: Punto[] = meses.slice(-9).map((x) => ({ ...x, periodo: x === u && !cerrado(u.fecha) ? etiquetaDecision(x.fecha) : mesCorto(x.fecha) }));
    const max = datos.reduce((a, b) => (b.valor > a.valor ? b : a));
    const fuente = 'BCU · activos de reserva (dato diario)';
    let filas = await guardarSerie(
      client,
      'reservas',
      puntos,
      {
        delta: { modo: 'M' },
        mejora: null,
        asof: etiquetaDecision(u.fecha).replace('-', ' '),
        extra: { label: 'vs récord', valor: u.valor < max.valor ? `−US$${fmt(max.valor - u.valor, 0)} M` : 'máximo', tono: 'neutral' },
        texto: `Activos de reserva del BCU: US$${fmt(u.valor, 0)} M al ${diaMesAnio(u.fecha)}. Cierre de ${mesLargo(previo.fecha)}: US$${fmt(previo.valor, 0)} M. Récord diario: US$${fmt(max.valor, 0)} M (${diaMesAnio(max.fecha)}).`,
      },
      { reemplazar: true },
    );
    const anio = u.fecha.slice(0, 4);
    const anuales = new Map(meses.filter((x) => x.fecha.slice(5, 7) === '12' && x.fecha >= '2015' && x.fecha.slice(0, 4) < anio).map((x) => [x.fecha.slice(0, 4), x.valor]));
    filas += await guardarHistorico(client, 'reservas', { periodo: `${anio}*`, valor: u.valor, nota: etiquetaDecision(u.fecha) }, anuales);
    filas += await guardarMetrica(client, 'fiscal', 'reservas_valor', { valor: u.valor, asof: diaMesAnio(u.fecha), fuente });
    return { filas, mensaje: `reservas US$${fmt(u.valor, 0)} M (${u.fecha})`, dato: u.fecha };
  },
};

/** ¿El mes de esa fecha ya terminó? (no quedan días hábiles después) */
const cerrado = (iso: string) => new Date().toISOString().slice(0, 7) > iso.slice(0, 7);

export const tareaBase: Tarea = {
  id: 'bcu_base',
  fuente: 'bcu',
  async run(client) {
    const datos = parseCsvDiario(await textoBcu('/Estadisticas-e-Indicadores/MonedayCredito/Base-Monetaria/base.csv'));
    const u = datos[datos.length - 1];
    if (!u || datos.length < 250) throw new Error('la planilla de base monetaria no trae datos diarios');
    if (u.valor < 20_000 || u.valor > 2_000_000) throw new Error(`base monetaria no creíble: ${u.valor}`);
    const filas = await guardarMetrica(client, 'fiscal', 'base_monetaria', { valor: u.valor, asof: diaMesAnio(u.fecha), fuente: 'BCU · base monetaria (dato diario)' });
    return { filas, mensaje: `base $${fmt(u.valor, 0)} M (${u.fecha})`, dato: u.fecha };
  },
};
