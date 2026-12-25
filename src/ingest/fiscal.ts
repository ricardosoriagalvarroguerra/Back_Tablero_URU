// MEF (resultado del sector público) y DGI (recaudación).

import type { Tarea } from './tipos.ts';
import { aTexto, conSigno, fmt, mesAnio, mesCorto, mesLargo, numero, textoPdf } from './formatos.ts';
import { guardarHistorico, guardarMetrica, guardarSerie, guardarSerieModulo, leerSerie, type Punto } from './guardar.ts';
import { enlaces, mesDe, pagina } from './portal.ts';
import { conUltimo, fetchBytes } from './red.ts';

/** Enlaces de un listado cuyo título o dirección nombra un mes, del más viejo al más nuevo. */
function porMes(html: string, coincide: (e: { href: string; titulo: string }) => boolean): { fecha: string; href: string }[] {
  const out = new Map<string, { fecha: string; href: string }>();
  for (const e of enlaces(html)) {
    const fecha = coincide(e) ? mesDe(e.titulo) ?? mesDe(e.href.replace(/-/g, ' ')) : null;
    if (fecha && !out.has(fecha)) out.set(fecha, { fecha, href: e.href });
  }
  return [...out.values()].sort((a, b) => a.fecha.localeCompare(b.fecha));
}

// ── Resultado fiscal ───────────────────────────────────────────────────

export function parseResultado(texto: string) {
  const P = '(-?\\d{1,2}(?:,\\d)?)% del PIB';
  const leer = (re: string, que: string) => {
    const m = texto.match(new RegExp(re));
    if (!m) throw new Error(`el informe del MEF no trae ${que} con el formato conocido`);
    return m;
  };
  const spg = leer(`Sector Público Global \\(SPG\\) fue (deficitario|superavitario) en ${P}, excluyendo el efecto del FSS`, 'el resultado del SPG');
  return {
    spg: numero(spg[2]) * (spg[1] === 'deficitario' ? -1 : 1),
    gcConFss: numero(leer(`\\(GC-BPS\\) se ubicó en ${P}`, 'el resultado GC-BPS')[1]),
    gc: numero(leer(`excluyendo los ingresos al FSS II, se ubicó en ${P}`, 'el resultado GC-BPS sin FSS')[1]),
    intereses: numero(leer(`pago de intereses del GC-BPS se ubicó en ${P}`, 'los intereses')[1]),
  };
}

export const tareaFiscal: Tarea = {
  id: 'mef_resultado',
  fuente: 'mef',
  async run(client) {
    const lista = porMes(await pagina('/ministerio-economia-finanzas/datos-y-estadisticas/estadisticas'), (e) => /^Resultado del Sector Público/i.test(e.titulo) && !/\.\w{3,4}$/.test(new URL(e.href).pathname));
    if (!lista.length) throw new Error('el listado del MEF no trae el resultado del sector público');
    // el último siempre (por si lo corrigen) y los que falten en la base, hasta tres
    const guardados = new Set((await leerSerie(client, 'resultado_fiscal', 12)).map((p) => p.fecha));
    const pedir = lista.filter((l, i) => i === lista.length - 1 || !guardados.has(l.fecha)).slice(-3);
    // (el MEF cambia la redacción cuando hay efectos puntuales: si es un mes viejo, se saltea)
    const d = await conUltimo(pedir, async (l) => ({ fecha: l.fecha, ...parseResultado(aTexto(await pagina(l.href))) }));
    const u = d[d.length - 1];
    const asof = `12m ${mesAnio(u.fecha)}`;
    const fuente = 'MEF · resultado del sector público';
    let filas = await guardarSerie(
      client,
      'resultado_fiscal',
      d.map((x): Punto => ({ fecha: x.fecha, valor: x.spg, periodo: mesCorto(x.fecha) })),
      {
        delta: { modo: 'pp', dec: 1 },
        mejora: 'sube',
        asof,
        extra: { label: 'GC-BPS', valor: `${fmt(u.gc)}%`, tono: u.gc < 0 ? 'neg' : 'pos' },
        texto: `Resultado del Sector Público Global en 12 meses, sin los ingresos del FSS II (MEF): ${fmt(u.spg)}% del PIB a ${mesLargo(u.fecha)}. Gobierno Central y BPS: ${fmt(u.gc)}% sin FSS y ${fmt(u.gcConFss)}% con FSS. Los intereses sumaron ${fmt(u.intereses)}% del PIB.`,
      },
    );
    const anio = u.fecha.slice(0, 4);
    filas += u.fecha.slice(5, 7) === '12'
      ? await guardarHistorico(client, 'resultado_fiscal', null, new Map([[anio, u.spg]]))
      : await guardarHistorico(client, 'resultado_fiscal', { periodo: `${anio}*`, valor: u.spg, nota: `12m ${mesCorto(u.fecha)}` });
    filas += await guardarSerieModulo(client, 'fiscal', 'result_global', await leerSerie(client, 'resultado_fiscal', 12));
    filas += await guardarMetrica(client, 'fiscal', 'result_global_pct', { valor: u.spg, asof, fuente });
    filas += await guardarMetrica(client, 'fiscal', 'result_global_periodo', { texto: `${asof} · sin FSS II` });
    const primario = `${asof} · GC-BPS sin FSS II`;
    filas += await guardarMetrica(client, 'fiscal', 'result_primario_pct', { valor: Number((u.gc + u.intereses).toFixed(1)), asof: primario, fuente: 'MEF (resultado más intereses)' });
    filas += await guardarMetrica(client, 'fiscal', 'result_primario_periodo', { texto: primario });
    filas += await guardarMetrica(client, 'fiscal', 'intereses_pct', { valor: u.intereses, asof: primario, fuente });
    return { filas, mensaje: `resultado SPG ${fmt(u.spg)}% del PIB (${asof})`, dato: u.fecha };
  },
};

// ── Recaudación ────────────────────────────────────────────────────────

export const tareaRecaudacion: Tarea = {
  id: 'dgi_recaudacion',
  fuente: 'dgi',
  async run(client) {
    const lista = porMes(await pagina('/direccion-general-impositiva/datos-y-estadisticas/estadisticas'), (e) => /informe-?(de-)?recaudacion/.test(e.href));
    const u = lista[lista.length - 1];
    if (!u) throw new Error('el listado de la DGI no trae el informe de recaudación');
    const pdf = enlaces(await pagina(u.href)).find((e) => /\.pdf$/i.test(new URL(e.href).pathname));
    if (!pdf) throw new Error('el informe de recaudación no tiene el PDF adjunto');
    const texto = await textoPdf(await fetchBytes(pdf.href));
    const m = texto.match(/variación interanual de la recaudación bruta fue (-?\d{1,2},\d)%/);
    if (!m || mesDe(texto.match(/millones de pesos en ([a-z]+ 20\d\d)/i)?.[1] ?? '') !== u.fecha) throw new Error('el informe de la DGI no trae la recaudación del mes con el formato conocido');
    const v = numero(m[1]);
    if (Math.abs(v) > 40) throw new Error(`variación de la recaudación no creíble: ${v}`);
    const asof = mesAnio(u.fecha);
    let filas = await guardarMetrica(client, 'fiscal', 'recaudacion_var_real', { valor: v, asof, fuente: 'DGI · recaudación bruta' });
    filas += await guardarMetrica(client, 'fiscal', 'recaudacion_periodo', { texto: asof });
    return { filas, mensaje: `recaudación ${conSigno(v)}% real i/a (${asof})`, dato: u.fecha };
  },
};
