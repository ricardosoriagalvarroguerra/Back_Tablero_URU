// Uruguay XXI: exportaciones mensuales de bienes (con zonas francas), del
// informe mensual en PDF.

import type { Tarea } from './tipos.ts';
import { conSigno, fmt, mesAnio, mesCorto, mesLargo, numero, textoPdf } from './formatos.ts';
import { guardarHistorico, guardarSerie, leerSerie } from './guardar.ts';
import { enlaces, mesDe } from './portal.ts';
import { conUltimo, fetchBytes } from './red.ts';

const LISTADO = 'https://www.uruguayxxi.gub.uy/es/centro-informacion/informes-de-comercio-exterior/';

/** Cifra del mes en la frase del resumen; las variaciones, de los «Total» de los cuadros (mes y acumulado). */
export function parseExportaciones(texto: string) {
  const mes = texto.match(/En ([a-z]+ de 20\d\d), las solicitudes de exportación, incluidas las zonas francas, alcanzaron US\$ ([\d.]+) millones/i);
  const fecha = mes && mesDe(mes[1]);
  const [m, a = m] = [...texto.matchAll(/Total ([\d.]+) ([\d.]+) (-?\d{1,3})%/g)].slice(0, 2).map((x) => ({ antes: numero(x[1]), ahora: numero(x[2]), ia: Number(x[3]) }));
  if (!mes || !fecha || !m || numero(mes[2]) !== m.ahora) throw new Error('el informe de Uruguay XXI no trae las cifras con el formato conocido');
  const cierra = (x: typeof m) => Math.abs((x.ahora / x.antes - 1) * 100 - x.ia) < 1.1;
  if (!cierra(m) || !cierra(a) || a.ahora < m.ahora) throw new Error('los cuadros del informe de Uruguay XXI no cierran');
  return { fecha, valor: m.ahora, ia: m.ia, acumulado: a.ahora, acumuladoIa: a.ia };
}

export const tareaExportaciones: Tarea = {
  id: 'uxxi_exportaciones',
  fuente: 'uruguayxxi',
  async run(client) {
    const html = Buffer.from(await fetchBytes(LISTADO)).toString('utf8');
    const lista = new Map<string, string>();
    for (const e of enlaces(html)) {
      const fecha = /informe-mensual-de-comercio-exterior-/.test(e.href) ? mesDe(e.href.replace(/[-/]/g, ' ')) : null;
      if (fecha) lista.set(fecha, new URL(new URL(e.href).pathname, LISTADO).href);
    }
    const orden = [...lista].sort(([a], [b]) => a.localeCompare(b));
    if (!orden.length) throw new Error('el listado de Uruguay XXI no trae informes mensuales');
    const guardados = new Set((await leerSerie(client, 'exportaciones', 12)).map((p) => p.fecha));
    const pedir = orden.filter(([f], i) => i === orden.length - 1 || !guardados.has(f)).slice(-3);
    const d = await conUltimo(pedir, async ([fecha, href]) => {
      const x = parseExportaciones(await textoPdf(await fetchBytes(`${href}?download=es`)));
      if (x.fecha !== fecha) throw new Error(`el informe de ${mesLargo(fecha)} trae datos de otro mes`);
      return x;
    });
    const u = d[d.length - 1];
    const enero = u.fecha.slice(5, 7) === '01';
    const tramo = enero ? 'ene' : `ene-${mesCorto(u.fecha)}`;
    const anio = u.fecha.slice(0, 4);
    let filas = await guardarSerie(
      client,
      'exportaciones',
      d.map((x) => ({ fecha: x.fecha, valor: x.valor, periodo: mesCorto(x.fecha) })),
      {
        delta: { modo: 'fijo', valor: u.ia, etiqueta: `${conSigno(u.ia, 0)}% i/a` },
        mejora: 'sube',
        asof: mesAnio(u.fecha),
        extra: { label: tramo, valor: `US$${fmt(u.acumulado, 0)} M`, tono: 'neutral' },
        texto: `Exportaciones de bienes (Uruguay XXI, solicitudes, incluye zonas francas): US$${fmt(u.valor, 0)} M en ${mesLargo(u.fecha)}, ${conSigno(u.ia, 0)}% interanual. En el año suman US$${fmt(u.acumulado, 0)} M (${conSigno(u.acumuladoIa, 0)}%).`,
      },
    );
    // la serie anual son totales: el año en curso sólo entra cuando cierra
    filas += await guardarHistorico(client, 'exportaciones', null, new Map(u.fecha.slice(5, 7) === '12' ? [[anio, u.acumulado]] : []));
    const enCurso = u.fecha.slice(5, 7) === '12' ? '' : ` · ${anio} en curso: ${tramo} ${fmt(u.acumulado, 0)}`;
    const r = await client.query(
      `UPDATE indicadores SET historico_nota = regexp_replace(historico_nota, ' · 20\\d\\d en curso: [^·]*$', '') || $1
        WHERE codigo = 'exportaciones' AND historico_nota IS DISTINCT FROM regexp_replace(historico_nota, ' · 20\\d\\d en curso: [^·]*$', '') || $1`,
      [enCurso],
    );
    return { filas: filas + (r.rowCount ?? 0), mensaje: `exportaciones US$${fmt(u.valor, 0)} M (${mesAnio(u.fecha)})`, dato: u.fecha };
  },
};
