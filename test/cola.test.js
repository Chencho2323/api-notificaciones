// Pruebas de la cola: politica de espera creciente, registro de intentos,
// programacion del reintento y paso a carta muerta.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { abrirBase } from '../src/esquema.js';
import { crearAdaptador } from '../src/canales.js';
import {
  cartaMuerta,
  encolar,
  intentar,
  intentosDe,
  politicaDeReintento,
  procesarPendientes,
  siguienteNumeroDeIntento,
  tomarPendientes,
} from '../src/cola.js';

const INICIO = new Date('2026-12-16T10:00:00.000Z');

/** Base en memoria con un canal de webhook y una plantilla de aviso. */
function preparar() {
  const base = abrirBase();
  const canalId = Number(
    base
      .prepare("INSERT INTO canal (nombre, tipo) VALUES ('avisos internos', 'webhook')")
      .run().lastInsertRowid,
  );
  const plantillaId = Number(
    base
      .prepare("INSERT INTO plantilla (clave, version, asunto, cuerpo) VALUES ('aviso', 1, 'Hola {{nombre}}', 'Su pedido {{pedido}} va en camino')")
      .run().lastInsertRowid,
  );
  return { base, canalId, plantillaId };
}

/** Webhook falso que siempre responde igual; cuenta los envios. */
function webhookFalso(respuesta, { cuerpo } = {}) {
  const envios = [];
  const adaptador = crearAdaptador('webhook', {
    url: 'https://ejemplo.test/hook',
    fetch: async (url, opciones) => {
      envios.push(JSON.parse(opciones.body));
      if (cuerpo) {
        cuerpo(envios.length);
      }
      return respuesta;
    },
  });
  return { adaptador, envios };
}

test('la politica crece con factor y se detiene en el tope', () => {
  const politica = politicaDeReintento({ maxIntentos: 5, esperaBaseMs: 1_000, factor: 2, esperaMaximaMs: 5_000 });
  assert.equal(politica.esperaMs(1), 1_000);
  assert.equal(politica.esperaMs(2), 2_000);
  assert.equal(politica.esperaMs(3), 4_000);
  assert.equal(politica.esperaMs(4), 5_000, 'el intento 4 deberia quedar recortado por el tope');
  assert.equal(politica.esperaMs(9), 5_000);
});

test('la desviacion reparte la espera dentro de la banda pedida', () => {
  const politica = politicaDeReintento({ esperaBaseMs: 1_000, desviacion: 0.5 });
  assert.equal(politica.esperaMs(1, () => 0), 500);
  assert.equal(politica.esperaMs(1, () => 0.5), 1_000);
  assert.equal(politica.esperaMs(1, () => 1), 1_500);
  assert.equal(politica.esperaMs(1, () => 7), 1_500, 'el azar fuera de rango se recorta');
});

test('una politica mal configurada se rechaza al construirla', () => {
  assert.throws(() => politicaDeReintento({ maxIntentos: 0 }), /maxIntentos/);
  assert.throws(() => politicaDeReintento({ factor: 0.5 }), /factor/);
  assert.throws(() => politicaDeReintento({ desviacion: 2 }), /desviacion/);
});

test('encolar deja la notificacion pendiente y lista para tomar', () => {
  const { base, canalId, plantillaId } = preparar();
  const creada = encolar(base, {
    plantillaId,
    canalId,
    destinatario: 'sistema-ventas',
    variables: { nombre: 'Ana', pedido: 'A-17' },
    ahora: INICIO,
  });

  assert.equal(creada.estado, 'pendiente');
  const lista = tomarPendientes(base, { ahora: INICIO });
  assert.equal(lista.length, 1);
  assert.equal(Number(lista[0].id), creada.id);
  assert.equal(JSON.parse(lista[0].variables_json).pedido, 'A-17');
  base.close();
});

test('encolar valida destinatario, variables y referencias existentes', () => {
  const { base, canalId, plantillaId } = preparar();
  assert.throws(() => encolar(base, { plantillaId, canalId, destinatario: '  ' }), /destinatario/);
  assert.throws(() => encolar(base, { plantillaId, canalId, destinatario: 'x', variables: [] }), /variables/);
  assert.throws(() => encolar(base, { plantillaId: 999, canalId, destinatario: 'x' }), /plantilla/);
  assert.throws(() => encolar(base, { plantillaId, canalId: 999, destinatario: 'x' }), /canal/);
  base.close();
});

test('un envio exitoso deja la notificacion enviada, con su intento registrado', async () => {
  const { base, canalId, plantillaId } = preparar();
  const { adaptador, envios } = webhookFalso({ ok: true, status: 202, headers: { get: () => 'ref-1' } });
  const politica = politicaDeReintento({ esperaBaseMs: 1_000 });

  const creada = encolar(base, {
    plantillaId,
    canalId,
    destinatario: 'sistema-ventas',
    variables: { nombre: 'Ana', pedido: 'A-17' },
    ahora: INICIO,
  });
  const resultado = await intentar(base, creada.id, { adaptador, politica, ahora: INICIO });

  assert.equal(resultado.estado, 'enviada');
  assert.equal(resultado.numero, 1);
  assert.equal(resultado.referencia, 'ref-1');
  assert.equal(envios.length, 1);
  assert.equal(envios[0].asunto, 'Hola Ana');
  assert.equal(envios[0].cuerpo, 'Su pedido A-17 va en camino');

  const intentos = intentosDe(base, creada.id);
  assert.equal(intentos.length, 1);
  assert.equal(intentos[0].estado, 'exitoso');

  // Ya enviada: no vuelve a la tanda ni se reintenta.
  assert.equal(tomarPendientes(base, { ahora: new Date(INICIO.getTime() + 60_000) }).length, 0);
  const otraVez = await intentar(base, creada.id, { adaptador, politica, ahora: INICIO });
  assert.equal(otraVez.omitido, true);
  assert.equal(envios.length, 1);
  base.close();
});

test('un fallo programa el reintento con la espera de la politica', async () => {
  const { base, canalId, plantillaId } = preparar();
  const { adaptador } = webhookFalso({ ok: false, status: 503, statusText: 'Service Unavailable' });
  const politica = politicaDeReintento({ maxIntentos: 4, esperaBaseMs: 1_000, factor: 2 });

  const creada = encolar(base, { plantillaId, canalId, destinatario: 'sistema-ventas', variables: { nombre: 'Ana', pedido: 'A-17' }, ahora: INICIO });
  const resultado = await intentar(base, creada.id, { adaptador, politica, ahora: INICIO });

  assert.equal(resultado.estado, 'fallida');
  assert.equal(resultado.numero, 1);
  assert.match(resultado.detalle, /503/);
  assert.equal(resultado.proximoIntentoEn, '2026-12-16T10:00:01.000Z');

  // Todavia no toca: la espera no ha pasado.
  assert.equal(tomarPendientes(base, { ahora: new Date('2026-12-16T10:00:00.500Z') }).length, 0);
  assert.equal(tomarPendientes(base, { ahora: new Date('2026-12-16T10:00:01.000Z') }).length, 1);
  base.close();
});

test('la espera crece entre intentos y el ultimo manda a carta muerta', async () => {
  const { base, canalId, plantillaId } = preparar();
  const { adaptador, envios } = webhookFalso({ ok: false, status: 500, statusText: 'Error' });
  const politica = politicaDeReintento({ maxIntentos: 3, esperaBaseMs: 1_000, factor: 3 });

  const creada = encolar(base, { plantillaId, canalId, destinatario: 'sistema-ventas', variables: { nombre: 'Ana', pedido: 'A-17' }, ahora: INICIO });

  const primero = await intentar(base, creada.id, { adaptador, politica, ahora: INICIO });
  assert.equal(primero.proximoIntentoEn, '2026-12-16T10:00:01.000Z');
  assert.equal(siguienteNumeroDeIntento(base, creada.id), 2);

  const segundo = await intentar(base, creada.id, {
    adaptador,
    politica,
    ahora: new Date('2026-12-16T10:00:01.000Z'),
  });
  assert.equal(segundo.estado, 'fallida');
  assert.equal(segundo.proximoIntentoEn, '2026-12-16T10:00:04.000Z', 'la espera pasa a 3 s');

  const tercero = await intentar(base, creada.id, {
    adaptador,
    politica,
    ahora: new Date('2026-12-16T10:00:04.000Z'),
  });
  assert.equal(tercero.estado, 'carta_muerta');
  assert.equal(tercero.proximoIntentoEn, null);
  assert.equal(envios.length, 3);

  const muertas = cartaMuerta(base);
  assert.equal(muertas.length, 1);
  assert.equal(Number(muertas[0].id), creada.id);

  // En carta muerta ya no se toma ni se reintenta.
  assert.equal(tomarPendientes(base, { ahora: new Date('2026-12-20T00:00:00.000Z') }).length, 0);
  const otraVez = await intentar(base, creada.id, { adaptador, politica, ahora: INICIO });
  assert.equal(otraVez.omitido, true);
  base.close();
});

test('un error de configuracion del canal va directo a carta muerta', async () => {
  const { base, canalId, plantillaId } = preparar();
  const politica = politicaDeReintento({ maxIntentos: 5, esperaBaseMs: 1_000 });
  const adaptadorRoto = {
    enviar() {
      throw new Error('Canal invalido: el tipo «paloma» no existe.');
    },
  };

  const creada = encolar(base, { plantillaId, canalId, destinatario: 'sistema-ventas', variables: { nombre: 'Ana', pedido: 'A-17' }, ahora: INICIO });
  const resultado = await intentar(base, creada.id, { adaptador: adaptadorRoto, politica, ahora: INICIO });

  assert.equal(resultado.estado, 'carta_muerta');
  assert.match(resultado.detalle, /configuracion/);
  assert.equal(intentosDe(base, creada.id).length, 1, 'no se gasta el resto de intentos');
  base.close();
});

test('procesarPendientes atiende la tanda y resume los estados', async () => {
  const { base, canalId, plantillaId } = preparar();
  const { adaptador } = webhookFalso({ ok: true, status: 200, headers: { get: () => null } });
  const politica = politicaDeReintento({ esperaBaseMs: 1_000 });

  const variables = { nombre: 'Ana', pedido: 'A-17' };
  const una = encolar(base, { plantillaId, canalId, destinatario: 'sistema-ventas', variables, ahora: INICIO });
  encolar(base, { plantillaId, canalId, destinatario: 'sistema-compras', variables, ahora: INICIO });

  const resumen = await procesarPendientes(base, { adaptador, politica, ahora: INICIO });
  assert.equal(resumen.tomadas, 2);
  assert.equal(resumen.enviadas, 2);
  assert.equal(resumen.fallidas, 0);
  assert.equal(resumen.cartasMuertas, 0);
  assert.equal(resumen.resultados[0].id, una.id);
  base.close();
});

test('una notificacion de un canal inactivo no se intenta', async () => {
  const { base, canalId, plantillaId } = preparar();
  base.prepare('UPDATE canal SET activo = 0 WHERE id = ?').run(canalId);
  const { adaptador } = webhookFalso({ ok: true, status: 200, headers: { get: () => null } });
  const politica = politicaDeReintento({ esperaBaseMs: 1_000 });

  const creada = encolar(base, { plantillaId, canalId, destinatario: 'sistema-ventas', variables: { nombre: 'Ana', pedido: 'A-17' }, ahora: INICIO });
  await assert.rejects(
    () => intentar(base, creada.id, { adaptador, politica, ahora: INICIO }),
    /inactivo/,
  );
  assert.equal(intentosDe(base, creada.id).length, 0);
  base.close();
});
