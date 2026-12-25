// BCU, cuentas nacionales y sector externo: PIB (total y por sector), cuenta
// corriente, deuda pública y balanza de bienes.

import type pg from 'pg';
import type { Tarea } from './tipos.ts';
import { pedirCotizaciones } from './bcu.ts';
import { aTexto, conSigno, decodificar, finDeMes, fmt, leerXlsx, mesAnio, mesCorto, mesLargo, mesNumero, numero, textoPdf, type Hoja } from './formatos.ts';
import { guardarHistorico, guardarMetrica, guardarSerie, guardarSerieModulo, type Punto } from './guardar.ts';
import { bytesBcu, textoBcu } from './red.ts';

const CUENTAS = '/Estadisticas-e-Indicadores/Cuentas%20Nacionales';

// ── Planillas trimestrales ─────────────────────────────────────────────

/** Trimestre como número correlativo: 1T2016 = 2016×4. */
type Trim = number;
const trim = (anio: number, t: number): Trim => anio * 4 + t - 1;
const anioT = (q: Trim) => Math.floor(q / 4);
const numT = (q: Trim) => (q % 4) + 1;
const etiquetaT = (q: Trim) => `${numT(q)}T${String(anioT(q)).slice(2)}`;
const finT = (q: Trim) => finDeMes(anioT(q), numT(q) * 3);
const ROMANOS = ['I', 'II', 'III', 'IV'];

type Tabla = Map<string, Map<Trim, number>>;

/**
 * Filas de una planilla trimestral por rótulo. Los trimestres se encabezan
 * «III 2026*» (cuentas nacionales) o «2026*.III» (balanza de pagos).
 */
export function tablaTrimestral(hoja: Hoja): Tabla {
  const leer = (c: unknown): Trim | null => {
    if (typeof c !== 'string') return null;
    const t = c.replace(/[*\s]+/g, ' ').trim();
    const m = t.match(/^(I{1,3}|IV) (20\d\d)$/) ?? t.replace(' ', '').match(/^(20\d\d)\.(I{1,3}|IV)$/);
    if (!m) return null;
    const [rom, anio] = /^\d/.test(m[1]) ? [m[2], m[1]] : [m[1], m[2]];
    return trim(Number(anio), ROMANOS.indexOf(rom) + 1);
  };
  const k = hoja.filas.findIndex((f) => f.filter((c) => leer(c) != null).length >= 8);
  if (k < 0) throw new Error(`${hoja.nombre}: no se encontró el encabezado de trimestres`);
  const cols = hoja.filas[k].map(leer);
  const tabla: Tabla = new Map();
  for (const f of hoja.filas.slice(k + 1)) {
    const rotulos = f.filter((c): c is string => typeof c === 'string' && c.trim() !== '').map((c) => c.replace(/\s+/g, ' ').trim());
    const serie = new Map<Trim, number>();
    f.forEach((v, i) => {
      if (cols[i] != null && typeof v === 'number') serie.set(cols[i]!, v);
    });
    if (serie.size) for (const r of rotulos) if (!tabla.has(r)) tabla.set(r, serie);
  }
  return tabla;
}

const planilla = async (ruta: string, hoja = 0) => tablaTrimestral(leerXlsx(await bytesBcu(ruta))[hoja]);

function fila(t: Tabla, rotulo: string): Map<Trim, number> {
  const f = [...t].find(([k]) => k.toLowerCase().startsWith(rotulo.toLowerCase()))?.[1];
  if (!f) throw new Error(`la planilla ya no trae la fila «${rotulo}»`);
  return f;
}

const varPct = (s: Map<Trim, number>, q: Trim, atras: number) => {
  const [a, b] = [s.get(q), s.get(q - atras)];
  return a != null && b ? (a / b - 1) * 100 : null;
};
const r2 = (v: number) => Number(v.toFixed(2));

/** «a, b y c» («e» delante de i-). */
const enumerar = (l: string[]) => l.reduce((t, x, i) => (i === 0 ? x : i < l.length - 1 ? `${t}, ${x}` : `${t} ${/^h?i/i.test(x) ? 'e' : 'y'} ${x}`), '');

// ── PIB ────────────────────────────────────────────────────────────────

/** Secciones CIIU de la planilla → rótulo del tablero. */
const SECTORES: [string, string][] = [
  ['A, B', 'Agro, pesca y minería'],
  ['C', 'Industria manufacturera'],
  ['D, E', 'Electricidad, gas y agua'],
  ['F', 'Construcción'],
  ['G, I', 'Comercio, alojamiento y comidas'],
  ['H, J', 'Transporte y TIC'],
  ['K', 'Servicios financieros'],
  ['M, N', 'Servicios profesionales'],
  ['O', 'Administración pública'],
  ['L, P, Q, R, S, T', 'Salud, educación y otros'],
];

export const tareaPib: Tarea = {
  id: 'bcu_pib',
  fuente: 'bcu',
  async run(client) {
    const [k, des] = await Promise.all([planilla(`${CUENTAS}/1.%20Actividades_K.xlsx`), planilla(`${CUENTAS}/5.%20Desestacionalizado.xlsx`)]);
    const pib = fila(k, 'PRODUCTO INTERNO BRUTO');
    const q = Math.max(...pib.keys());
    const ia = varPct(pib, q, 4);
    const tt = varPct(fila(des, 'PRODUCTO INTERNO BRUTO'), q, 1);
    if (ia == null || tt == null) throw new Error('la planilla del PIB no alcanza para calcular la variación');
    const puntos: Punto[] = [];
    for (let t = q - 7; t <= q; t++) {
      const v = varPct(pib, t, 4);
      if (v != null) puntos.push({ fecha: finT(t), valor: r2(v), periodo: etiquetaT(t) });
    }
    const sectores = SECTORES.map(([codigo, label]) => {
      const s = k.get(codigo);
      const v = s && varPct(s, q, 4);
      if (v == null) throw new Error(`la planilla del PIB ya no trae el sector ${codigo}`);
      return { label, valor: r2(v) };
    }).sort((a, b) => b.valor - a.valor);
    // crecimiento de cada año completo
    const total = (anio: number) => [1, 2, 3, 4].reduce((s, t) => s + (pib.get(trim(anio, t)) ?? NaN), 0);
    const anuales = new Map<string, number>();
    for (let a = 2017; a <= anioT(q); a++) {
      const v = (total(a) / total(a - 1) - 1) * 100;
      if (Number.isFinite(v)) anuales.set(String(a), Number(v.toFixed(1)));
    }
    const asof = `${numT(q)}T ${anioT(q)}`;
    const fuente = 'BCU · Cuentas Nacionales';
    const lista = (l: typeof sectores) => enumerar(l.map((s) => `${s.label[0].toLowerCase()}${s.label.slice(1)} (${conSigno(s.valor)}%)`));
    const caen = sectores.filter((s) => s.valor <= -0.05).reverse();
    let filas = await guardarSerie(
      client,
      'pib',
      puntos,
      {
        delta: { modo: 'pp', dec: 1 },
        mejora: 'sube',
        asof,
        extra: { label: 'trimestral', valor: `${conSigno(tt)}%`, tono: tt >= 0 ? 'pos' : 'neg' },
        texto:
          `PIB, variación interanual (BCU): ${conSigno(ia)}% en el ${asof} y ${conSigno(tt)}% frente al trimestre anterior, sin estacionalidad. ` +
          `Lideraron ${lista(sectores.slice(0, 3))}` + (caen.length ? `; cayeron ${lista(caen.slice(0, 3))}.` : '; no cayó ningún sector.'),
      },
      { reemplazar: true },
    );
    const vigente = anuales.has(String(anioT(q))) ? null : { periodo: `${etiquetaT(q)}*`, valor: r2(ia), nota: 'variación interanual' };
    filas += await guardarHistorico(client, 'pib', vigente, anuales);
    filas += await guardarSerieModulo(client, 'actividad', 'pib', puntos);
    filas += await guardarMetrica(client, 'actividad', 'pib_var_interanual', { valor: r2(ia), asof, fuente });
    filas += await guardarMetrica(client, 'actividad', 'pib_trimestral', { valor: r2(tt), asof, fuente });
    if (anuales.has('2025')) filas += await guardarMetrica(client, 'actividad', 'pib_anual2025', { valor: anuales.get('2025'), asof, fuente });
    filas += await guardarSectores(client, sectores, asof);
    return { filas, mensaje: `PIB ${conSigno(ia)}% i/a (${asof})`, dato: finT(q) };
  },
};

async function guardarSectores(client: pg.PoolClient, sectores: { label: string; valor: number }[], asof: string): Promise<number> {
  const { rows } = await client.query<{ label: string; valor: string; asof: string }>('SELECT label, valor, asof FROM pib_sectores ORDER BY orden');
  const clave = (l: { label: string; valor: number | string }[]) => l.map((s) => `${s.label}|${Number(s.valor).toFixed(2)}`).join();
  if (clave(rows) === clave(sectores) && rows.every((r) => r.asof === asof)) return 0;
  await client.query('DELETE FROM pib_sectores');
  for (const [i, s] of sectores.entries())
    await client.query('INSERT INTO pib_sectores (orden, label, valor, asof) VALUES ($1, $2, $3, $4)', [i, s.label, s.valor, asof]);
  return sectores.length;
}

// ── Cuenta corriente ───────────────────────────────────────────────────

export const tareaCuentaCorriente: Tarea = {
  id: 'bcu_cuenta_corriente',
  fuente: 'bcu',
  async run(client) {
    const hojas = leerXlsx(await bytesBcu('/Estadisticas-e-Indicadores/Balanza%20de%20Pagos/dse_bp_m6_arm_scn.xlsx'));
    const cc = fila(tablaTrimestral(hojas.find((h) => /1$/.test(h.nombre.trim())) ?? hojas[1]), '1. Cuenta Corriente');
    const pesos = fila(await planilla(`${CUENTAS}/2.%20Actividades_C.xlsx`), 'PRODUCTO INTERNO BRUTO');
    const q = Math.max(...[...cc.keys()].filter((t) => pesos.has(t)));
    // PIB en dólares: cada trimestre a su tipo de cambio promedio
    const desde = q - 11;
    const tc = new Map<Trim, number[]>();
    const anios = Array.from({ length: anioT(q) - anioT(desde) + 1 }, (_, i) => anioT(desde) + i);
    // el servicio del BCU no responde rangos de más de un año
    const cotizaciones = await Promise.all(anios.map((a) => pedirCotizaciones(`${a}-01-01`, a === anioT(q) ? finT(q) : `${a}-12-31`)));
    for (const c of cotizaciones.flat()) {
      const t = trim(Number(c.fecha.slice(0, 4)), Math.ceil(Number(c.fecha.slice(5, 7)) / 3));
      tc.set(t, [...(tc.get(t) ?? []), c.valor]);
    }
    const doce = (t: Trim) => {
      let saldo = 0;
      let pib = 0;
      for (let i = t - 3; i <= t; i++) {
        const d = tc.get(i);
        if (!d || d.length < 50 || !cc.has(i) || !pesos.has(i)) return null;
        saldo += cc.get(i)!;
        pib += pesos.get(i)! / (d.reduce((a, b) => a + b, 0) / d.length);
      }
      return { saldo, pct: r2((saldo / pib) * 100) };
    };
    const u = doce(q);
    if (!u) throw new Error('faltan datos para los últimos 12 meses de cuenta corriente');
    const puntos: Punto[] = [];
    const anuales = new Map<string, number>();
    for (let t = q - 8; t <= q; t++) {
      const v = doce(t);
      if (!v) continue;
      puntos.push({ fecha: finT(t), valor: v.pct, periodo: etiquetaT(t) });
      if (numT(t) === 4) anuales.set(String(anioT(t)), v.pct);
    }
    const saldo = `${u.saldo < 0 ? '−' : ''}US$${fmt(Math.abs(u.saldo), 0)} M`;
    const asof = `12m ${mesAnio(finT(q))}`;
    let filas = await guardarSerie(
      client,
      'cuenta_corriente',
      puntos,
      {
        delta: { modo: 'pp', dec: 1 },
        mejora: null,
        asof,
        extra: { label: 'saldo 12 meses', valor: saldo, tono: 'neutral' },
        texto: `Saldo de la cuenta corriente de la balanza de pagos en los últimos 12 meses (BCU): ${saldo} a ${mesLargo(finT(q))}, ${fmt(u.pct)}% del PIB en dólares (cada trimestre a su tipo de cambio promedio).`,
      },
      { reemplazar: true },
    );
    const anio = String(anioT(q));
    filas += await guardarHistorico(client, 'cuenta_corriente', anuales.has(anio) ? null : { periodo: `${anio}*`, valor: u.pct, nota: `12m a ${mesCorto(finT(q))}` }, anuales);
    const periodo = `12m a ${mesAnio(finT(q))}`;
    filas += await guardarMetrica(client, 'externo', 'cc_pct', { valor: u.pct, asof: periodo, fuente: `BCU · Balanza de Pagos (${saldo})` });
    filas += await guardarMetrica(client, 'externo', 'cc_periodo', { texto: periodo });
    return { filas, mensaje: `cuenta corriente ${fmt(u.pct)}% del PIB (${asof})`, dato: finT(q) };
  },
};

// ── Deuda pública ──────────────────────────────────────────────────────

type Traza = { name?: string; x?: unknown; y?: unknown };

/** Series de los gráficos del informe (cada gráfico guarda sus datos en un JSON). */
export function trazas(html: string): { nombre: string; puntos: { fecha: string; valor: number }[] }[] {
  const out: { nombre: string; puntos: { fecha: string; valor: number }[] }[] = [];
  for (const m of html.matchAll(/<script type="application\/json" data-for="[^"]*">([\s\S]*?)<\/script>/g)) {
    let datos: Traza[] = [];
    try {
      datos = (JSON.parse(m[1]) as { x?: { data?: Traza[] } }).x?.data ?? [];
    } catch {
      continue; // un gráfico ilegible no invalida los demás
    }
    if (!Array.isArray(datos)) continue;
    for (const t of datos) {
      if (!t?.name || !Array.isArray(t.x) || !Array.isArray(t.y)) continue;
      const y = t.y as unknown[];
      const puntos = (t.x as unknown[]).flatMap((x, i) =>
        typeof x === 'string' && /^\d{4}-\d{2}-\d{2}/.test(x) && typeof y[i] === 'number' ? [{ fecha: x.slice(0, 10), valor: y[i] as number }] : [],
      );
      if (puntos.length) out.push({ nombre: decodificar(t.name), puntos });
    }
  }
  return out;
}

export const tareaDeuda: Tarea = {
  id: 'bcu_deuda',
  fuente: 'bcu',
  async run(client) {
    const html = await textoBcu('/Estadisticas-e-Indicadores/Finanzas%20Pblicas/informe_ffpp.html');
    const T = trazas(html);
    const serie = (nombre: string) => {
      const s = T.find((t) => t.nombre === nombre)?.puntos;
      if (!s?.length) throw new Error(`el informe de deuda ya no trae la serie «${nombre}»`);
      return s;
    };
    const bruta = serie('Deuda Bruta SPG').map((p) => ({ ...p, valor: Number(p.valor.toFixed(1)) }));
    const u = bruta[bruta.length - 1];
    const enFecha = (s: { fecha: string; valor: number }[]) => s.find((p) => p.fecha === u.fecha)?.valor;
    // la neta se lee de la frase del informe y tiene que coincidir con uno de sus gráficos
    const frase = aTexto(html).match(/Deuda Pública Neta se ubicó en (\d{1,3},\d)% del PIB/);
    const neta = frase ? numero(frase[1]) : NaN;
    if (!T.some((t) => t.nombre.startsWith('% del PIB') && Math.abs((enFecha(t.puntos) ?? NaN) - neta) < 0.06)) throw new Error('la deuda neta del texto no coincide con la de los gráficos');
    const [pesos, indexada] = [enFecha(serie('Pesos')), enFecha(serie('Indexada'))];
    if (pesos == null || indexada == null) throw new Error('el informe de deuda no trae la composición por moneda del último trimestre');
    const local = Math.floor((pesos + indexada) * 1000) / 10;
    const asof = mesAnio(u.fecha);
    const fuente = 'BCU · informe de finanzas públicas';
    let filas = await guardarSerie(
      client,
      'deuda',
      bruta.slice(-9).map((p) => ({ ...p, periodo: `${mesCorto(p.fecha)}-${p.fecha.slice(2, 4)}` })),
      {
        delta: { modo: 'pp', dec: 1 },
        mejora: 'baja',
        asof,
        extra: { label: 'neta', valor: `${fmt(neta)}%`, tono: 'neutral' },
        texto: `Deuda bruta del Sector Público Global (BCU): ${fmt(u.valor)}% del PIB a ${mesLargo(u.fecha)}; descontados los activos, la neta es ${fmt(neta)}%. El ${fmt(Math.floor(local), 0)}% está en moneda nacional.`,
      },
      { reemplazar: true },
    );
    const anio = u.fecha.slice(0, 4);
    const anuales = new Map(bruta.filter((p) => p.fecha.endsWith('-12-31')).map((p) => [p.fecha.slice(0, 4), p.valor]));
    filas += await guardarHistorico(client, 'deuda', anuales.has(anio) ? null : { periodo: `${anio}*`, valor: u.valor, nota: mesCorto(u.fecha) }, anuales);
    for (const modulo of ['fiscal', 'externo']) filas += await guardarMetrica(client, modulo, 'deuda_bruta_pct', { valor: u.valor, asof, fuente });
    filas += await guardarMetrica(client, 'fiscal', 'deuda_neta_pct', { valor: neta, asof, fuente });
    filas += await guardarMetrica(client, 'fiscal', 'deuda_moneda_local_pct', { valor: Math.floor(local), asof, fuente });
    // el monto en dólares sólo está en una planilla .xls: si es de otro trimestre, se retira
    const r = await client.query(`UPDATE metricas SET valor = NULL, asof = $1 WHERE modulo = 'externo' AND clave = 'deuda_total_usd' AND asof IS DISTINCT FROM $1`, [asof]);
    return { filas: filas + (r.rowCount ?? 0), mensaje: `deuda bruta ${fmt(u.valor)}%, neta ${fmt(neta)}% del PIB (${asof})`, dato: u.fecha };
  },
};

// ── Balanza de bienes ──────────────────────────────────────────────────

/** Cuadro 1 del informe: tres bloques (año, 12 meses, mes) con saldo, exportaciones e importaciones. */
export function parseBalanza(texto: string): { fecha: string; exportaciones: number; importaciones: number; saldo: number; saldo12m: number } {
  const cab = texto.match(/^\s*([A-Za-zÁ-ú]+) DE (20\d\d)/i);
  const mes = cab && mesNumero(cab[1]);
  if (!cab || !mes) throw new Error('el informe de comercio exterior no empieza con el mes');
  const N = '(-?\\d{1,3}(?:\\.\\d{3})*)';
  const V = '-?\\d+,\\d';
  const re = new RegExp(`SALDO ${N} ${N} .*?EXPORTACIONES FOB ${N} ${N} ${V} .*?IMPORTACIONES FOB ${N} ${N} ${V} `, 'g');
  const b = [...texto.matchAll(re)].slice(0, 3).map((m) => ({ saldo: numero(m[2]) / 1000, exp: numero(m[4]) / 1000, imp: numero(m[6]) / 1000 }));
  if (b.length !== 3 || b.some((x) => Math.abs(x.exp - x.imp - x.saldo) > 0.01)) throw new Error('el cuadro 1 del informe de comercio exterior no cierra (exportaciones − importaciones ≠ saldo)');
  const [mesB, , doce] = [...b].sort((x, y) => x.exp - y.exp);
  if (mesB !== b[2] || doce !== b[1]) throw new Error('el cuadro 1 del informe de comercio exterior cambió de orden');
  return { fecha: finDeMes(Number(cab[2]), mes), exportaciones: mesB.exp, importaciones: mesB.imp, saldo: mesB.saldo, saldo12m: doce.saldo };
}

export const tareaBalanza: Tarea = {
  id: 'bcu_balanza',
  fuente: 'bcu',
  async run(client) {
    const b = parseBalanza(await textoPdf(await bytesBcu('/Estadisticas-e-Indicadores/ComercioExterior_ICB/informe_mensual.pdf')));
    const periodo = `${mesAnio(b.fecha)} · FOB, sin zonas francas`;
    const fuente = `BCU · Comercio Exterior de Bienes · 12 meses ${fmt(b.saldo12m, 0).replace('−', '−US$')} M`;
    let filas = 0;
    for (const [clave, v] of [['balanza_export', b.exportaciones], ['balanza_import', b.importaciones], ['balanza_saldo', b.saldo]] as const)
      filas += await guardarMetrica(client, 'externo', clave, { valor: Math.round(v), asof: periodo, fuente });
    filas += await guardarMetrica(client, 'externo', 'balanza_periodo', { texto: periodo });
    return { filas, mensaje: `balanza de bienes ${fmt(b.saldo, 0)} M (${mesAnio(b.fecha)})`, dato: b.fecha };
  },
};
