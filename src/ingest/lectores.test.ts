// Lectores de la ingesta contra textos reales de cada organismo (nov–dic 2026).
// Si una fuente cambia la redacción, el lector tiene que fallar, no inventar.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCotizaciones } from './bcu.ts';
import { parseBalanza } from './bcu-cuentas.ts';
import { parseCsvDiario, parseDecisiones, parseEncuesta } from './bcu-monetario.ts';
import { parseResultado } from './fiscal.ts';
import { conSigno, fmt, numero } from './formatos.ts';
import { validar } from './guardar.ts';
import { parseHacienda } from './inac.ts';
import { leerIpc } from './ine.ts';
import { mesDe } from './portal.ts';
import { leerHoras, msHastaProxima } from './programar.ts';
import { parseExportaciones } from './uruguayxxi.ts';

test('números, signos y meses en español', () => {
  assert.equal(numero('1.330.978'), 1330978);
  assert.equal(numero('-3,7'), -3.7);
  assert.equal(fmt(-0.77), '−0,8');
  assert.equal(conSigno(0.25, 2), '+0,25');
  assert.equal(mesDe('Resultado del Sector Público a setiembre de 2026'), '2026-09-30');
});

test('BCU · decisiones del COPOM', () => {
  const html =
    'Comunicados del Comité de Política Monetaria 23 de diciembre de 2026 El BCU incrementa la Tasa de Política Monetaria a 6,25% Comunicado del Comité de Política Monetaria Buscar ' +
    '16 de noviembre de 2026 El BCU mantiene la Tasa de Política Monetaria en 6% Comunicado del Comité de Política Monetaria ;#Institucional;# 16/11/2026 ' +
    '8 de octubre de 2026 El BCU incrementa la Tasa de Política Monetaria en 25 puntos básicos hasta 6% Comunicado del Comité de Política Monetaria';
  assert.deepEqual(parseDecisiones(html), [
    { fecha: '2026-10-08', tasa: 6 },
    { fecha: '2026-11-16', tasa: 6 },
    { fecha: '2026-12-23', tasa: 6.25 },
  ]);
});

test('BCU · la meta de inflación no se confunde con la tasa', () => {
  const html = '1 de marzo de 2027 El BCU sube la tasa a 6,50% para converger a la meta de 4,5% Comunicado del Comité de Política Monetaria';
  assert.deepEqual(parseDecisiones(html), [{ fecha: '2027-03-01', tasa: 6.5 }]);
});

test('BCU · encuesta de expectativas', () => {
  const csv = 'fecha,infla_t_median,infla_12m_median,infla_24m_median\n2026-11-01,5.07,4.645,4.5649999999999995\n2026-12-01,5.1,4.56,4.54\n';
  assert.deepEqual(parseEncuesta(csv).at(-1), { fecha: '2026-12-15', m12: 4.56, m24: 4.54, cierre: 5.1 });
  assert.throws(() => parseEncuesta('fecha,otra\n2026-12-01,1\n'), /ya no trae la columna/);
});

test('BCU · series diarias', () => {
  assert.deepEqual(parseCsvDiario('título;;\n;;22-dic-26;18.560,1;x\n;;23-dic-26;18.527;x\n'), [
    { fecha: '2026-12-22', valor: 18560.1 },
    { fecha: '2026-12-23', valor: 18527 },
  ]);
});

test('BCU · balanza de bienes: el mes es el tercer bloque y tiene que cerrar', () => {
  const texto =
    'OCTUBRE DE 2026 2025* 2026* var % ' +
    'SALDO -672.524 -1.729.435 -2.590.197 -3.505.709 EXPORTACIONES FOB 9.388.646 9.410.687 0,2 5.866.115 5.677.747 -3,2 IMPORTACIONES FOB 10.061.170 11.140.122 10,7 8.456.312 9.183.456 8,6 ' +
    'SALDO -1.099.112 -1.970.640 -3.180.935 -4.216.270 EXPORTACIONES FOB 11.003.758 11.226.576 2,0 6.920.307 6.762.291 -2,3 IMPORTACIONES FOB 12.102.870 13.197.216 9,0 10.101.242 10.978.561 8,7 ' +
    'SALDO -303.668 -487.367 -457.698 -583.396 EXPORTACIONES FOB 918.420 843.610 -8,1 596.059 531.662 -10,8 IMPORTACIONES FOB 1.222.089 1.330.978 8,9 1.053.758 1.115.058 5,8 ';
  assert.deepEqual(parseBalanza(texto), { fecha: '2026-10-31', exportaciones: 843.61, importaciones: 1330.978, saldo: -487.367, saldo12m: -1970.64 });
  assert.throws(() => parseBalanza(texto.replace('843.610', '943.610')), /no cierra/);
});

test('BCU · cotizaciones del dólar', () => {
  const xml = '<x><datoscotizaciones.dato xmlns="Cotiza"><Fecha>2026-12-24</Fecha><TCC>41.3</TCC><TCV>41.3</TCV></datoscotizaciones.dato></x>';
  assert.deepEqual(parseCotizaciones(xml), [{ fecha: '2026-12-24', valor: 41.3 }]);
});

test('INE · IPC', () => {
  const p = (resumen: string) => [{ href: '', titulo: 'Índice de Precios del Consumo (IPC) Noviembre 2026', publicada: '2026-12-03', resumen }];
  const [x] = leerIpc(p('El IPC de Noviembre 2026 registró una variación mensual de 0,30%, acumulada en el año 5,14% y en los últimos 12 meses de 5,04%.'));
  assert.deepEqual(x, { mes: 0.3, anio: 5.14, doce: 5.04, fecha: '2026-11-30', publicada: '2026-12-03' });
  assert.throws(() => leerIpc(p('El IPC de noviembre subió.')), /no trae las cifras/);
});

test('MEF · resultado del sector público', () => {
  const texto =
    'el resultado del Gobierno Central - Banco de Previsión Social (GC-BPS) se ubicó en -3,7% del PIB (i). Los ingresos al FSS II representaron 0,4% del PIB, por lo que el resultado fiscal del GC-BPS, ' +
    'excluyendo los ingresos al FSS II, se ubicó en -4,1% del PIB. Por su parte, el pago de intereses del GC-BPS se ubicó en 2,4% del PIB. ' +
    'Finalmente, el resultado del Sector Público Global (SPG) fue deficitario en 4,7% del PIB, excluyendo el efecto del FSS II.';
  assert.deepEqual(parseResultado(texto), { spg: -4.7, gcConFss: -3.7, gc: -4.1, intereses: 2.4 });
  assert.throws(() => parseResultado(texto.replace('fue deficitario en', 'quedó en')), /no trae el resultado del SPG/);
});

test('Uruguay XXI · exportaciones: la frase y los cuadros tienen que coincidir', () => {
  const texto =
    'En noviembre de 2026, las solicitudes de exportación, incluidas las zonas francas, alcanzaron US$ 1.100 millones y marcaron un crecimiento interanual de 3%. ' +
    'Aduanas 760 856 13% Zonas Francas (*) 306 244 -20% Total 1.066 1.100 3% Aduanas 8.422 8.757 4% Zonas Francas (*) 3.970 3.768 -5% Total 12.392 12.524 1%';
  assert.deepEqual(parseExportaciones(texto), { fecha: '2026-11-30', valor: 1100, ia: 3, acumulado: 12524, acumuladoIa: 1 });
  assert.throws(() => parseExportaciones(texto.replace('US$ 1.100', 'US$ 1.200')), /formato conocido/);
});

test('INAC · novillo en 4ª balanza', () => {
  const texto = 'Novillo en 4ta bza. 5,950 5,997 -0,8 Novillo 45 días Semana actual: del 13/12/2026 al 19/12/2026';
  assert.deepEqual(parseHacienda(texto), { desde: '2026-12-13', hasta: '2026-12-19', precio: 5.95, previo: 5.997, varPct: -0.8 });
  assert.throws(() => parseHacienda(texto.replace('5,950', '6,950')), /no cierra/);
});

test('un valor fuera de rango corta la tarea', () => {
  assert.equal(validar('tpm', 6.25), 6.25);
  assert.throws(() => validar('tpm', 625), /fuera del rango/);
  assert.throws(() => validar('ipc_interanual', NaN), /fuera del rango/);
});

test('horarios de la ingesta', () => {
  assert.deepEqual(leerHoras('21:17, 11:17'), [677, 1277]);
  assert.equal(leerHoras('25:00'), null);
  assert.equal(msHastaProxima([677, 1277], Date.UTC(2026, 11, 24, 21, 17)), 14 * 3_600_000);
});
