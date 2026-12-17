// Pruebas de la API REST: encolar, consultar, forzar un intento, procesar la
// tanda y leer la carta muerta. Cada prueba levanta el servidor en un puerto
// libre y habla HTTP real con fetch.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { abrirBase } from '../src/esquema.js';
import { politicaDeReintento } from '../src/cola.js';
import { crearServidor } from '../src/api.js';

/** Arranca el servidor en un puerto libre y devuelve la base de la URL. */
function levantar({ adaptadores = {}, ahora = null } = {}) {
  const base = abrirBase();
  base
    .prepare("INSERT INTO canal (nombre, tipo) VALUES ('avisos internos', 'webhook')")
    .run();
  base
    .prepare("INSERT INTO canal (nombre, tipo) VALUES ('mensajes de texto', 'sms')")
    .run();
  base
    .prepare(
      "INSERT INTO plantilla (clave, version, asunto, cuerpo) VALUES ('aviso', 1, 'Hola {{nombre}}', 'Su pedido {{pedido}} va en camino')",
    )
    .run();

  const servidor = crearServidor({
    base,
    politica: politicaDeReintento({ maxIntentos: 2, esperaBaseMs: 1_000, factor: 2 }),
    adaptadores,
    ahora,
  });

  return new Promise((resolver) => {
    servidor.listen(0, '127.0.0.1', () => {
      const { port } = servidor.address();
      resolver({
        base,
        servidor,
        url: `http://127.0.0.1:${port}`,
        cerrar: () =>
          new Promise((listo) => {
            servidor.close(() => {
              base.close();
              listo();
            });
          }),
      });
    });
  });
}

/**
 * Envia JSON y decodifica la respuesta.
 * Va con `node:http` a proposito: `fetch` global toma el proxy del entorno y
 * el proxy no deja pasar el bucle local, asi que la prueba no llegaria nunca
 * al servidor que acaba de levantar.
 */
function pedir(url, ruta, { metodo = 'GET', cuerpo = null } = {}) {
  const destino = new URL(ruta, url);
  const carga = cuerpo === null ? null : Buffer.from(JSON.stringify(cuerpo));
  const opciones = {
    method: metodo,
    hostname: destino.hostname,
    port: destino.port,
    path: `${destino.pathname}${destino.search}`,
  };
  if (carga !== null) {
    opciones.headers = { 'content-type': 'application/json', 'content-length': carga.length };
  }

  return new Promise((resolver, rechazar) => {
    const peticion = http.request(opciones, (respuesta) => {
      const trozos = [];
      respuesta.on('data', (trozo) => trozos.push(trozo));
      respuesta.on('end', () => {
        const texto = Buffer.concat(trozos).toString('utf8');
        resolver({
          estado: respuesta.statusCode,
          datos: texto === '' ? null : JSON.parse(texto),
        });
      });
    });
    peticion.on('error', rechazar);
    if (carga !== null) {
      peticion.write(carga);
    }
    peticion.end();
  });
}

test('la raiz y la salud responden con la identidad del servicio', async () => {
  const api = await levantar();
  try {
    const salud = await pedir(api.url, '/salud');
    assert.equal(salud.estado, 200);
    assert.equal(salud.datos.estado, 'ok');

    const raiz = await pedir(api.url, '/');
    assert.equal(raiz.estado, 200);
    assert.ok(Array.isArray(raiz.datos.rutas));
  } finally {
    await api.cerrar();
  }
});

test('encolar por clave de plantilla y nombre de canal devuelve la notificacion creada', async () => {
  const api = await levantar();
  try {
    const creada = await pedir(api.url, '/notificaciones', {
      metodo: 'POST',
      cuerpo: {
        clavePlantilla: 'aviso',
        canal: 'mensajes de texto',
        destinatario: '+573001234567',
        variables: { nombre: 'Ana', pedido: 'A-1' },
      },
    });
    assert.equal(creada.estado, 201);
    assert.equal(creada.datos.estado, 'pendiente');
    assert.equal(creada.datos.destinatario, '+573001234567');

    const listado = await pedir(api.url, '/notificaciones?estado=pendiente');
    assert.equal(listado.estado, 200);
    assert.equal(listado.datos.notificaciones.length, 1);
    assert.deepEqual(listado.datos.notificaciones[0].variables, { nombre: 'Ana', pedido: 'A-1' });
  } finally {
    await api.cerrar();
  }
});

test('un cuerpo sin plantilla responde 400 y una plantilla inexistente responde 404', async () => {
  const api = await levantar();
  try {
    const sinNada = await pedir(api.url, '/notificaciones', {
      metodo: 'POST',
      cuerpo: { destinatario: 'x' },
    });
    assert.equal(sinNada.estado, 400);
    assert.equal(sinNada.datos.error.codigo, 'solicitud_invalida');

    const fantasma = await pedir(api.url, '/notificaciones', {
      metodo: 'POST',
      cuerpo: { clavePlantilla: 'no-existe', canal: 'mensajes de texto', destinatario: 'x' },
    });
    assert.equal(fantasma.estado, 404);
    assert.equal(fantasma.datos.error.codigo, 'no_encontrado');
  } finally {
    await api.cerrar();
  }
});

test('procesar entrega por el adaptador inyectado y deja la notificacion enviada', async () => {
  const bandeja = [];
  const api = await levantar({ adaptadores: { sms: { bandeja } } });
  try {
    await pedir(api.url, '/notificaciones', {
      metodo: 'POST',
      cuerpo: {
        clavePlantilla: 'aviso',
        canal: 'mensajes de texto',
        destinatario: '+573001234567',
        variables: { nombre: 'Ana', pedido: 'A-2' },
      },
    });

    const tanda = await pedir(api.url, '/procesar', { metodo: 'POST', cuerpo: {} });
    assert.equal(tanda.estado, 200);
    assert.equal(tanda.datos.enviadas, 1);
    assert.equal(bandeja.length, 1);
    assert.match(bandeja[0].cuerpo, /A-2/);

    const detalle = await pedir(api.url, '/notificaciones/1');
    assert.equal(detalle.estado, 200);
    assert.equal(detalle.datos.notificacion.estado, 'enviada');
    assert.equal(detalle.datos.intentos.length, 1);
    assert.equal(detalle.datos.intentos[0].estado, 'exitoso');
  } finally {
    await api.cerrar();
  }
});

test('un fallo de entrega deja la notificacion fallida con el proximo intento agendado', async () => {
  const inicio = new Date('2026-12-17T10:00:00.000Z');
  const api = await levantar({
    adaptadores: {
      webhook: {
        url: 'https://ejemplo.test/hook',
        fetch: async () => ({ ok: false, status: 503, statusText: 'Service Unavailable' }),
      },
    },
    ahora: inicio,
  });
  try {
    await pedir(api.url, '/notificaciones', {
      metodo: 'POST',
      cuerpo: {
        clavePlantilla: 'aviso',
        canal: 'avisos internos',
        destinatario: 'sistema-ventas',
        variables: { nombre: 'Ana', pedido: 'A-3' },
      },
    });

    const primero = await pedir(api.url, '/notificaciones/1/intentos', { metodo: 'POST' });
    assert.equal(primero.estado, 200);
    assert.equal(primero.datos.estado, 'fallida');
    assert.equal(
      primero.datos.proximoIntentoEn,
      new Date(inicio.getTime() + 1_000).toISOString(),
      'el reintento deberia quedar a la espera de la politica',
    );

    // La notificacion ya no esta lista: la pasada inmediata no la toma.
    const tanda = await pedir(api.url, '/procesar', { metodo: 'POST', cuerpo: {} });
    assert.equal(tanda.datos.tomadas, 0);
  } finally {
    await api.cerrar();
  }
});

test('un error de configuracion del canal va directo a carta muerta', async () => {
  const api = await levantar();
  try {
    await pedir(api.url, '/notificaciones', {
      metodo: 'POST',
      cuerpo: {
        clavePlantilla: 'aviso',
        canal: 'avisos internos',
        destinatario: 'sistema-ventas',
        variables: { nombre: 'Ana', pedido: 'A-4' },
      },
    });

    // Sin url configurada el adaptador de webhook no se puede armar: es un
    // error de configuracion y no tiene sentido reintentarlo.
    const primero = await pedir(api.url, '/notificaciones/1/intentos', { metodo: 'POST' });
    assert.equal(primero.estado, 200);
    assert.equal(primero.datos.estado, 'carta_muerta');

    const muertas = await pedir(api.url, '/carta-muerta');
    assert.equal(muertas.estado, 200);
    assert.equal(muertas.datos.notificaciones.length, 1);
    assert.equal(muertas.datos.notificaciones[0].id, 1);

    const repetido = await pedir(api.url, '/notificaciones/1/intentos', { metodo: 'POST' });
    assert.equal(repetido.estado, 409);
    assert.equal(repetido.datos.error.codigo, 'estado_final');
  } finally {
    await api.cerrar();
  }
});
