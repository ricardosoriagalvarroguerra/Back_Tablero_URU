// Fuente BCU: dólar interbancario desde el web service público de cotizaciones
// (SOAP «awsbcucotizaciones»). Pide el año en curso, hace UPSERT de los últimos
// 45 días en el indicador `tipo_cambio` y pone al día lo que depende de la
// cotización: el máximo del año y el dato vigente de la serie anual.
//
//   BCU_WS_URL  endpoint (default: servicio público del BCU)
//   BCU_MONEDA  código de moneda del BCU (default 2225: dólar USA billete)
//   BCU_GRUPO   grupo de cotizaciones (default 0)

import type pg from 'pg';
import type { Tarea } from './tipos.ts';
import { conSigno, diaMesAnio, fmt, mesLargo } from './formatos.ts';
import { guardarTexto } from './guardar.ts';
import { fetchTexto, isoHoy, isoMenosDias, etiquetaDia, upsertObservaciones } from './util.ts';

const URL_WS = process.env.BCU_WS_URL ?? 'https://cotizaciones.bcu.gub.uy/wscotizaciones/servlet/awsbcucotizaciones';
const MONEDA = process.env.BCU_MONEDA ?? '2225';
const GRUPO = process.env.BCU_GRUPO ?? '0';
/** Ventana que se guarda: cubre el gráfico y repone la serie si se reaplica el seed. */
const DIAS = 45;

type Cotizacion = { fecha: string; valor: number };

function sobre(desde: string, hasta: string): string {
  return `<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:cot="Cotiza">
  <soapenv:Header/>
  <soapenv:Body>
    <cot:wsbcucotizaciones.Execute>
      <cot:Entrada>
        <cot:Moneda><cot:item>${MONEDA}</cot:item></cot:Moneda>
        <cot:FechaDesde>${desde}</cot:FechaDesde>
        <cot:FechaHasta>${hasta}</cot:FechaHasta>
        <cot:Grupo>${GRUPO}</cot:Grupo>
      </cot:Entrada>
    </cot:wsbcucotizaciones.Execute>
  </soapenv:Body>
</soapenv:Envelope>`;
}

/** Extrae {fecha, valor} de cada <datoscotizaciones.dato> (tolera prefijo de namespace y atributos: el BCU responde con xmlns="Cotiza"). */
export function parseCotizaciones(xml: string): Cotizacion[] {
  const tag = (bloque: string, nombre: string) =>
    bloque.match(new RegExp(`<(?:\\w+:)?${nombre}>([^<]*)</(?:\\w+:)?${nombre}>`))?.[1]?.trim();
  const bloques = xml.split(/<(?:\w+:)?datoscotizaciones\.dato(?:\s[^>]*)?>/).slice(1);
  const out: Cotizacion[] = [];
  for (const b of bloques) {
    const fecha = tag(b, 'Fecha');
    const valor = Number(tag(b, 'TCV') ?? tag(b, 'TCC'));
    if (fecha && /^\d{4}-\d{2}-\d{2}$/.test(fecha) && Number.isFinite(valor) && valor > 0) out.push({ fecha, valor });
  }
  return out.sort((a, b) => a.fecha.localeCompare(b.fecha));
}

/** Cotizaciones del dólar interbancario entre dos fechas. */
export async function pedirCotizaciones(desde: string, hasta: string): Promise<Cotizacion[]> {
  const xml = await fetchTexto(URL_WS, {
    method: 'POST',
    headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: 'Cotizaaction/AWSBCUCOTIZACIONES.Execute' },
    body: sobre(desde, hasta),
  });
  const datos = parseCotizaciones(xml);
  if (!datos.length) throw new Error('respuesta sin cotizaciones (revisar BCU_MONEDA/BCU_GRUPO)');
  return datos;
}

/** Máximo de las cotizaciones del año del último dato. */
export function maximoDelAnio(datos: Cotizacion[]): Cotizacion {
  const anio = datos[datos.length - 1].fecha.slice(0, 4);
  return datos.filter((d) => d.fecha.startsWith(anio)).reduce((a, b) => (b.valor > a.valor ? b : a));
}

/** Última cotización de cada año presente en los datos. */
export function ultimaPorAnio(datos: Cotizacion[]): Map<string, number> {
  return new Map(datos.map((d) => [d.fecha.slice(0, 4), d.valor])); // vienen en orden: queda la última
}

/** Lo que el tablero muestra junto al dólar y cambia con la cotización. */
const pesos = (v: number) => `$${fmt(v, 3)}`;

/** Último dato, extremos y variación del año y del mes; `datos` arranca el 1 de enero. */
async function describir(client: pg.PoolClient, datos: Cotizacion[]): Promise<string> {
  const u = datos[datos.length - 1];
  const anio = u.fecha.slice(0, 4);
  const delAnio = datos.filter((d) => d.fecha.startsWith(anio));
  const min = delAnio.reduce((a, b) => (b.valor < a.valor ? b : a));
  const max = maximoDelAnio(datos);
  const cierreMes = datos.filter((d) => d.fecha < u.fecha.slice(0, 7)).pop();
  const { rows } = await client.query<{ valor: string }>(
    `SELECT h.valor FROM indicador_historico h JOIN indicadores i ON i.id = h.indicador_id WHERE i.codigo = 'tipo_cambio' AND h.periodo = $1`,
    [String(Number(anio) - 1)],
  );
  const cambio = (base: number) => `${conSigno((u.valor / base - 1) * 100)}%`;
  const variaciones = [cierreMes && `${cambio(cierreMes.valor)} en lo que va de ${mesLargo(u.fecha).split(' ')[0]}`, rows[0] && `${cambio(Number(rows[0].valor))} en ${anio}`].filter(Boolean);
  return (
    `Dólar interbancario (BCU): ${pesos(u.valor)} al ${diaMesAnio(u.fecha)}` +
    (variaciones.length ? `, ${variaciones.join(' y ')}` : '') +
    `. Rango del año: entre ${pesos(min.valor)} (${etiquetaDia(min.fecha)}) y ${pesos(max.valor)} (${etiquetaDia(max.fecha)}).`
  );
}

async function actualizarDerivados(client: pg.PoolClient, datos: Cotizacion[]): Promise<number> {
  const max = '$' + maximoDelAnio(datos).valor.toFixed(2).replace('.', ',');
  const extra = await client.query(
    `UPDATE indicadores SET extra_label = 'máximo del año', extra_valor = $1, extra_tono = 'neutral'
      WHERE codigo = 'tipo_cambio' AND (extra_label, extra_valor) IS DISTINCT FROM ('máximo del año', $1)`,
    [max],
  );
  let filas = (extra.rowCount ?? 0) + (await guardarTexto(client, 'tipo_cambio', await describir(client, datos)));
  // «2026*» = dato vigente del año; cuando el año termina queda en su último cierre
  for (const [anio, valor] of ultimaPorAnio(datos)) {
    const r = await client.query(
      `UPDATE indicador_historico h SET valor = $1 FROM indicadores i
        WHERE i.id = h.indicador_id AND i.codigo = 'tipo_cambio' AND h.periodo = $2 AND h.valor IS DISTINCT FROM $1`,
      [valor, `${anio}*`],
    );
    filas += r.rowCount ?? 0;
  }
  return filas;
}

export const tareaDolar: Tarea = {
  id: 'bcu_dolar',
  fuente: 'bcu',
  async run(client) {
    const hoy = isoHoy();
    const ventana = isoMenosDias(DIAS);
    const inicioAnio = `${hoy.slice(0, 4)}-01-01`;
    const datos = await pedirCotizaciones(ventana < inicioAnio ? ventana : inicioAnio, hoy);
    const recientes = datos.filter((d) => d.fecha >= ventana);
    const observaciones = await upsertObservaciones(
      client,
      'tipo_cambio',
      recientes.map((d) => ({ ...d, periodo: etiquetaDia(d.fecha) })),
    );
    const filas = observaciones + (await actualizarDerivados(client, datos));
    const ultimo = datos[datos.length - 1];
    return {
      filas,
      mensaje: `${recientes.length} cotizaciones; último ${ultimo.fecha} = ${ultimo.valor}`,
      dato: ultimo.fecha,
    };
  },
};
