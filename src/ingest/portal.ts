// Portal gub.uy: listados de publicaciones del INE, el MEF y la DGI. Cada
// listado se pide una sola vez por corrida aunque lo usen varias tareas.

import { MES_RE, aTexto, decodificar, finDeMes, mesNumero } from './formatos.ts';
import { fetchBytes } from './red.ts';

const PORTAL = 'https://www.gub.uy';
const VIGENCIA_MS = 5 * 60_000;
const memoria = new Map<string, { hasta: number; html: Promise<string> }>();

/** HTML de una página del portal, recordado unos minutos. */
export function pagina(ruta: string): Promise<string> {
  const url = new URL(ruta, PORTAL).href;
  const previa = memoria.get(url);
  if (previa && previa.hasta > Date.now()) return previa.html;
  const html = fetchBytes(url).then((b) => Buffer.from(b).toString('utf8'));
  memoria.set(url, { hasta: Date.now() + VIGENCIA_MS, html });
  html.catch(() => memoria.delete(url)); // un error no se recuerda
  return html;
}

export interface Enlace {
  href: string;
  titulo: string;
}

export function enlaces(html: string): Enlace[] {
  return [...html.matchAll(/<a\b[^>]*?\bhref=(["'])(.*?)\1[^>]*>([\s\S]*?)<\/a>/g)].map((m) => ({
    href: new URL(decodificar(m[2]), PORTAL).href,
    titulo: aTexto(m[3]),
  }));
}

export interface Publicacion extends Enlace {
  /** Día de publicación, ISO. */
  publicada: string;
  resumen: string;
}

/** Publicaciones de un listado: título, enlace, día y resumen. */
export function publicaciones(html: string): Publicacion[] {
  return [...html.matchAll(/<article\b[\s\S]*?<\/article>/g)].flatMap(([a]) => {
    const [e] = enlaces(a.match(/<h3\b[\s\S]*?<\/h3>/)?.[0] ?? '');
    const d = a.match(/(\d\d)\/(\d\d)\/(20\d\d)/);
    if (!e || !d) return [];
    const resumen = [...a.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/g)].map((p) => aTexto(p[1])).join(' ');
    return [{ ...e, publicada: `${d[3]}-${d[2]}-${d[1]}`, resumen }];
  });
}

const RE_MES_ANIO = new RegExp(`${MES_RE}(?: de)? (20\\d\\d)`, 'i');

/** «… Noviembre 2026», «… a octubre de 2026» → fin de ese mes en ISO. */
export function mesDe(texto: string): string | null {
  const m = texto.match(RE_MES_ANIO);
  return m ? finDeMes(Number(m[2]), mesNumero(m[1])!) : null;
}
