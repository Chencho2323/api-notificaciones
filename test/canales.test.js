// Pruebas de los adaptadores de canal: validacion de destinatarios, envio
// exitoso, fallo de entrega sin excepcion y errores de configuracion.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { adaptadorParaCanal, crearAdaptador, TIPOS_DE_CANAL } from '../src/canales.js';

/* ------------------------------------------------------------------ webhook */

test('el webhook envia un POST JSON y devuelve la referencia', async () => {
  const llamadas = [];
  const fetchFalso = async (url, opciones) => {
    llamadas.push({ url, opciones });
    return {
      ok: true,
      status: 202,
      statusText: 'Accepted',
      headers: { get: (nombre) => (nombre === 'x-referencia' ? 'abc-123' : null) },
    };
  };

  const canal = crearAdaptador('webhook', { url: 'https://ejemplo.test/hook', fetch: fetchFalso });
  const resultado = await canal.enviar({
    destinatario: 'sistema-facturacion',
    asunto: 'Aviso',
    cuerpo: 'Factura 42 lista',
  });

  assert.equal(resultado.exitoso, true);
  assert.equal(resultado.referencia, 'abc-123');
  assert.equal(llamadas.length, 1);
  assert.equal(llamadas[0].url, 'https://ejemplo.test/hook');
  assert.equal(llamadas[0].opciones.method, 'POST');
  assert.equal(llamadas[0].opciones.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(llamadas[0].opciones.body), {
    destinatario: 'sistema-facturacion',
    asunto: 'Aviso',
    cuerpo: 'Factura 42 lista',
  });
});

test('el webhook convierte una respuesta no exitosa en fallo, sin lanzar', async () => {
  const fetchFalso = async () => ({ ok: false, status: 503, statusText: 'Service Unavailable' });
  const canal = crearAdaptador('webhook', { url: 'https://ejemplo.test/hook', fetch: fetchFalso });

  const resultado = await canal.enviar({ destinatario: 'x', cuerpo: 'hola' });
  assert.equal(resultado.exitoso, false);
  assert.match(resultado.detalle, /503/);
});

test('el webhook convierte un error de red en fallo, sin lanzar', async () => {
  const fetchFalso = async () => {
    const error = new Error('connect ECONNREFUSED');
    error.name = 'TypeError';
    throw error;
  };
  const canal = crearAdaptador('webhook', { url: 'https://ejemplo.test/hook', fetch: fetchFalso });

  const resultado = await canal.enviar({ destinatario: 'x', cuerpo: 'hola' });
  assert.equal(resultado.exitoso, false);
  assert.match(resultado.detalle, /ECONNREFUSED/);
});

test('el webhook rechaza una url que no es http', () => {
  assert.throws(() => crearAdaptador('webhook', { url: 'ftp://ejemplo.test/hook' }), /http/);
  assert.throws(() => crearAdaptador('webhook', {}), /url/);
});

/* ------------------------------------------------------------------- correo */

test('el correo valida la direccion y delega en el transporte', async () => {
  const enviados = [];
  const transporte = async (mensaje) => {
    enviados.push(mensaje);
    return 'msg-77';
  };
  const canal = crearAdaptador('correo', { transporte, de: 'avisos@inheritdevs.com' });

  assert.equal(canal.validarDestinatario('cliente@ejemplo.com'), 'cliente@ejemplo.com');
  assert.throws(() => canal.validarDestinatario('cliente-sin-arroba'), /direccion de correo/);

  const resultado = await canal.enviar({
    destinatario: 'cliente@ejemplo.com',
    asunto: 'Su pedido',
    cuerpo: 'Ya salio',
  });

  assert.equal(resultado.exitoso, true);
  assert.equal(resultado.referencia, 'msg-77');
  assert.deepEqual(enviados[0], {
    de: 'avisos@inheritdevs.com',
    para: 'cliente@ejemplo.com',
    asunto: 'Su pedido',
    cuerpo: 'Ya salio',
  });
});

test('el correo reporta el rechazo del transporte sin lanzar', async () => {
  const transporte = async () => {
    throw new Error('buzon lleno');
  };
  const canal = crearAdaptador('correo', { transporte });

  const resultado = await canal.enviar({ destinatario: 'cliente@ejemplo.com', cuerpo: 'hola' });
  assert.equal(resultado.exitoso, false);
  assert.match(resultado.detalle, /buzon lleno/);
});

test('el canal de correo exige un transporte', () => {
  assert.throws(() => crearAdaptador('correo', {}), /transporte/);
});

/* ---------------------------------------------------------------------- sms */

test('el sms simulado acepta telefonos y guarda el mensaje en la bandeja', async () => {
  const bandeja = [];
  const canal = crearAdaptador('sms', { bandeja });

  assert.equal(canal.validarDestinatario('+57 300 123 4567'), '+57 300 123 4567');
  assert.throws(() => canal.validarDestinatario('abc'), /telefono/);

  const primero = await canal.enviar({ destinatario: '+57 300 123 4567', cuerpo: 'Codigo: 4455' });
  const segundo = await canal.enviar({ destinatario: '3164925290', cuerpo: 'Segundo' });

  assert.equal(primero.exitoso, true);
  assert.equal(primero.referencia, 'sms-simulado-1');
  assert.equal(segundo.referencia, 'sms-simulado-2');
  assert.equal(bandeja.length, 2);
  assert.equal(bandeja[0].destinatario, '+57 300 123 4567');
  assert.equal(bandeja[0].cuerpo, 'Codigo: 4455');
  assert.equal(bandeja[1].destinatario, '3164925290');
});

/* ------------------------------------------------------------- fabrica */

test('crearAdaptador rechaza tipos desconocidos', () => {
  assert.throws(() => crearAdaptador('paloma', {}), /no existe/);
  assert.deepEqual(TIPOS_DE_CANAL, ['webhook', 'correo', 'sms']);
});

test('adaptadorParaCanal toma el tipo de la fila de la base', () => {
  const canal = adaptadorParaCanal({ id: 1, nombre: 'avisos', tipo: 'sms' }, { bandeja: [] });
  assert.equal(canal.tipo, 'sms');
  assert.throws(() => adaptadorParaCanal({ tipo: 'telepatia' }, {}), /no se reconoce/);
  assert.throws(() => adaptadorParaCanal(null, {}), /tabla canal/);
});
