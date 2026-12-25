// Descargas de la ingesta: texto y binarios con timeout, tope de tamaño y
// verificación TLS siempre activa.
//
// www.bcu.gub.uy no manda su certificado intermedio, así que un cliente estricto
// lo rechaza (los navegadores lo completan solos). Acá se completa la cadena con
// los intermedios de certs/bcu-intermedios.pem y, si cambiaron, con los que sí
// manda cotizaciones.bcu.gub.uy (mismo emisor). El certificado tiene que validar
// igual contra una raíz de confianza: nunca se desactiva la verificación.

import { readFileSync } from 'node:fs';
import https from 'node:https';
import tls, { type DetailedPeerCertificate, type TLSSocket } from 'node:tls';
import { USER_AGENT } from './util.ts';

const MAX_BYTES = 25 * 1024 * 1024;
const INTERMEDIOS = readFileSync(new URL('./certs/bcu-intermedios.pem', import.meta.url), 'utf8')
  .split(/(?<=-----END CERTIFICATE-----)/)
  .map((s) => s.trim())
  .filter(Boolean);

/** Archivo o página que no usa la cadena del BCU. */
export async function fetchBytes(url: string, init: RequestInit = {}, timeoutMs = 30_000): Promise<Uint8Array> {
  const headers = new Headers(init.headers);
  if (!headers.has('User-Agent')) headers.set('User-Agent', USER_AGENT);
  const res = await fetch(url, { ...init, headers, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`);
  if (Number(res.headers.get('content-length') ?? 0) > MAX_BYTES) throw new Error(`${url}: respuesta demasiado grande`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length > MAX_BYTES) throw new Error(`${url}: respuesta demasiado grande`);
  return bytes;
}

type Respuesta = { bytes: Buffer; cadena: string[] };

const aPem = (der: Buffer) =>
  `-----BEGIN CERTIFICATE-----\n${der.toString('base64').replace(/(.{64})/g, '$1\n').trimEnd()}\n-----END CERTIFICATE-----`;

/** Intermedios que mandó el servidor (sin el propio ni la raíz). */
function intermediosDe(socket: TLSSocket): string[] {
  const out: string[] = [];
  const vistos = new Set<string>();
  let c: DetailedPeerCertificate | undefined = socket.getPeerCertificate(true);
  while (c?.raw && !vistos.has(c.fingerprint256)) {
    if (vistos.size && c.issuerCertificate?.fingerprint256 !== c.fingerprint256) out.push(aPem(c.raw));
    vistos.add(c.fingerprint256);
    c = c.issuerCertificate;
  }
  return out;
}

function pedir(url: string, ca: string[], timeoutMs: number): Promise<Respuesta> {
  return new Promise((ok, mal) => {
    const req = https.get(
      url,
      { ca: [...tls.getCACertificates('default'), ...ca], headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(timeoutMs) },
      (res) => {
        const cadena = intermediosDe(res.socket as TLSSocket);
        if (res.statusCode !== 200) {
          res.resume();
          return mal(new Error(`${url} → HTTP ${res.statusCode}`));
        }
        const partes: Buffer[] = [];
        let total = 0;
        res.on('data', (b: Buffer) => {
          total += b.length;
          if (total > MAX_BYTES) req.destroy(new Error(`${url}: respuesta demasiado grande`));
          else partes.push(b);
        });
        res.on('end', () => ok({ bytes: Buffer.concat(partes), cadena }));
        res.on('error', mal);
      },
    );
    req.on('error', mal);
  });
}

const CADENA_INCOMPLETA = new Set(['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY']);
const URL_CADENA = 'https://cotizaciones.bcu.gub.uy/wscotizaciones/servlet/awsbcucotizaciones?wsdl';

export const BCU = 'https://www.bcu.gub.uy';

/** Descarga de www.bcu.gub.uy completando la cadena de certificados. */
export async function bytesBcu(ruta: string, timeoutMs = 45_000): Promise<Buffer> {
  const url = new URL(ruta, BCU).href;
  try {
    return (await pedir(url, INTERMEDIOS, timeoutMs)).bytes;
  } catch (err) {
    if (!CADENA_INCOMPLETA.has((err as NodeJS.ErrnoException).code ?? '')) throw err;
    // el BCU renovó el certificado con otro emisor: se toma la cadena que publica su servicio de cotizaciones
    const { cadena } = await pedir(URL_CADENA, [], timeoutMs);
    return (await pedir(url, cadena, timeoutMs)).bytes;
  }
}

export const textoBcu = async (ruta: string) => (await bytesBcu(ruta)).toString('utf8');

/** Lee varios informes: el último es obligatorio; uno anterior que falle se omite (se reintenta en la próxima corrida). */
export async function conUltimo<T, R>(lista: T[], leer: (x: T) => Promise<R>): Promise<R[]> {
  const r = await Promise.allSettled(lista.map(leer));
  const ultimo = r[r.length - 1];
  if (ultimo?.status === 'rejected') throw ultimo.reason;
  return r.flatMap((x) => (x.status === 'fulfilled' ? [x.value] : []));
}
