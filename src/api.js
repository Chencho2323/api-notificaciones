// Interfaz HTTP del servicio de notificaciones.
//
// Expone la cola como una API REST sobre `node:http`, sin dependencias: quien
// la usa encola, consulta el estado, fuerza un intento y procesa la tanda.
// Los adaptadores de canal se inyectan al crear el servidor, porque llevan
// configuracion (url, transporte) que no vive en la base.

import http from 'node:http';

import { describir } from './index.js';
import {
  cartaMuerta,
  encolar,
  intentar,
  intentosDe,
  procesarPendientes,
} from './cola.js';
import { crearAdaptador } from './canales.js';
import { obtenerPlantilla } from './plantillas.js';

const LIMITE_CUERPO_BYTES = 1_000_000;
const LIMITE_POR_DEFECTO = 50;

/* ------------------------------------------------------------------ errores */

/** Error con codigo HTTP y codigo de aplicacion para el cliente. */
class ErrorHttp extends Error {
  constructor(estado, codigo, mensaje) {
    super(mensaje);
    this.estado = estado;
    this.codigo = codigo;
  }
}

/**
 * Traduce un error de negocio a una respuesta HTTP.
 * Los errores de datos son 400; lo que no existe es 404; las variables que
 * faltan para renderizar son 422 porque el cuerpo venia bien formado.
 */
function comoErrorHttp(error) {
  if (error instanceof ErrorHttp) {
    return error;
  }
  const mensaje = String(error?.message ?? error);
  if (/^Faltan variables/.test(mensaje)) {
    return new ErrorHttp(422, 'variables_faltantes', mensaje);
  }
  if (/no existe la (notificacion|plantilla|canal)/.test(mensaje)) {
    return new ErrorHttp(404, 'no_encontrado', mensaje);
  }
  if (/^(Cola|Plantilla|Canal) invalida/.test(mensaje)) {
    return new ErrorHttp(400, 'solicitud_invalida', mensaje);
  }
  return new ErrorHttp(500, 'error_interno', mensaje);
}

/* -------------------------------------------------------------------- cuerpo */

/** Lee el cuerpo completo con un tope, para no aceptar un JSON sin fin. */
async function leerCuerpo(peticion) {
  const trozos = [];
  let total = 0;
  for await (const trozo of peticion) {
    total += trozo.length;
    if (total > LIMITE_CUERPO_BYTES) {
      throw new ErrorHttp(413, 'cuerpo_demasiado_grande', 'El cuerpo pasa del limite permitido.');
    }
    trozos.push(trozo);
  }
  const texto = Buffer.concat(trozos).toString('utf8');
  if (texto.trim() === '') {
    return {};
  }
  try {
    const datos = JSON.parse(texto);
    if (datos === null || typeof datos !== 'object' || Array.isArray(datos)) {
      throw new ErrorHttp(400, 'json_invalido', 'El cuerpo debe ser un objeto JSON.');
    }
    return datos;
  } catch (error) {
    if (error instanceof ErrorHttp) {
      throw error;
    }
    throw new ErrorHttp(400, 'json_invalido', 'El cuerpo no es un JSON valido.');
  }
}

/** Responde JSON con el estado pedido y cierra. */
function responder(respuesta, estado, datos) {
  const texto = JSON.stringify(datos);
  respuesta.writeHead(estado, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(texto),
  });
  respuesta.end(texto);
}

/* --------------------------------------------------------------- resolución */

/** Lee un entero de la ruta o de la consulta, con valor por defecto. */
function enteroDeTexto(valor, campo, porDefecto = null) {
  if (valor === null || valor === undefined || valor === '') {
    if (porDefecto !== null) {
      return porDefecto;
    }
    throw new ErrorHttp(400, 'solicitud_invalida', `Falta el campo ${campo}.`);
  }
  const numero = Number(valor);
  if (!Number.isInteger(numero) || numero <= 0) {
    throw new ErrorHttp(400, 'solicitud_invalida', `El campo ${campo} debe ser un entero mayor que cero.`);
  }
  return numero;
}

/** Encuentra el canal por id o por nombre; explica si no esta. */
function canalDeLaSolicitud(base, { canalId, canal }) {
  if (canalId !== undefined && canalId !== null) {
    const id = enteroDeTexto(canalId, 'canalId');
    const fila = base.prepare('SELECT * FROM canal WHERE id = ?').get(id);
    if (fila === undefined) {
      throw new ErrorHttp(404, 'no_encontrado', `No existe el canal con id ${id}.`);
    }
    return fila;
  }
  if (typeof canal === 'string' && canal.trim() !== '') {
    const fila = base.prepare('SELECT * FROM canal WHERE nombre = ?').get(canal.trim());
    if (fila === undefined) {
      throw new ErrorHttp(404, 'no_encontrado', `No existe el canal «${canal.trim()}».`);
    }
    return fila;
  }
  throw new ErrorHttp(400, 'solicitud_invalida', 'Falta canalId o el nombre del canal.');
}

/** Encuentra la plantilla por id o por clave (ultima version). */
function plantillaDeLaSolicitud(base, { plantillaId, clavePlantilla }) {
  if (plantillaId !== undefined && plantillaId !== null) {
    const id = enteroDeTexto(plantillaId, 'plantillaId');
    const fila = base.prepare('SELECT * FROM plantilla WHERE id = ?').get(id);
    if (fila === undefined) {
      throw new ErrorHttp(404, 'no_encontrado', `No existe la plantilla con id ${id}.`);
    }
    return fila;
  }
  if (typeof clavePlantilla === 'string' && clavePlantilla.trim() !== '') {
    const fila = obtenerPlantilla(base, clavePlantilla.trim());
    if (fila === null) {
      throw new ErrorHttp(404, 'no_encontrado', `No existe la plantilla «${clavePlantilla.trim()}».`);
    }
    return fila;
  }
  throw new ErrorHttp(400, 'solicitud_invalida', 'Falta plantillaId o clavePlantilla.');
}

/** Adaptador para una fila de canal, armado con la configuracion inyectada. */
function adaptadorDelCanal(adaptadores, filaCanal) {
  if (typeof adaptadores === 'function') {
    return adaptadores(filaCanal);
  }
  const opciones = adaptadores?.[filaCanal.tipo] ?? adaptadores?.[filaCanal.nombre] ?? {};
  return crearAdaptador(filaCanal.tipo, opciones);
}

/** Fila de notificacion con las variables ya decodificadas. */
function presentarNotificacion(fila) {
  return {
    id: Number(fila.id),
    plantillaId: Number(fila.plantilla_id),
    canalId: Number(fila.canal_id),
    destinatario: fila.destinatario,
    estado: fila.estado,
    variables: JSON.parse(fila.variables_json),
    creadoEn: fila.creado_en,
    actualizadoEn: fila.actualizado_en,
    proximoIntentoEn: fila.proximo_intento_en ?? null,
  };
}

/* -------------------------------------------------------------------- rutas */

/** Arma el manejador de peticiones con la base y la configuracion dadas. */
function armarManejador({ base, politica, adaptadores, ahora }) {
  return async function manejar(peticion, respuesta) {
    try {
      const url = new URL(peticion.url ?? '/', 'http://localhost');
      const ruta = url.pathname.replace(/\/+$/, '') || '/';
      const metodo = peticion.method ?? 'GET';

      if (ruta === '/' && metodo === 'GET') {
        return responder(respuesta, 200, {
          servicio: describir(),
          rutas: [
            'GET /salud',
            'GET /canales',
            'GET /plantillas',
            'POST /notificaciones',
            'GET /notificaciones',
            'GET /notificaciones/:id',
            'POST /notificaciones/:id/intentos',
            'POST /procesar',
            'GET /carta-muerta',
          ],
        });
      }

      if (ruta === '/salud' && metodo === 'GET') {
        return responder(respuesta, 200, { estado: 'ok', servicio: describir() });
      }

      if (ruta === '/canales' && metodo === 'GET') {
        const canales = base
          .prepare('SELECT id, nombre, tipo, activo FROM canal ORDER BY nombre')
          .all()
          .map((fila) => ({ ...fila, id: Number(fila.id), activo: Number(fila.activo) === 1 }));
        return responder(respuesta, 200, { canales });
      }

      if (ruta === '/plantillas' && metodo === 'GET') {
        const clave = url.searchParams.get('clave');
        const filas =
          clave === null
            ? base.prepare('SELECT * FROM plantilla ORDER BY clave, version').all()
            : base.prepare('SELECT * FROM plantilla WHERE clave = ? ORDER BY version').all(clave);
        return responder(respuesta, 200, {
          plantillas: filas.map((fila) => ({ ...fila, id: Number(fila.id) })),
        });
      }

      if (ruta === '/notificaciones' && metodo === 'POST') {
        const cuerpo = await leerCuerpo(peticion);
        const plantilla = plantillaDeLaSolicitud(base, cuerpo);
        const canal = canalDeLaSolicitud(base, cuerpo);
        const creada = encolar(base, {
          plantillaId: Number(plantilla.id),
          canalId: Number(canal.id),
          destinatario: cuerpo.destinatario,
          variables: cuerpo.variables ?? {},
          ahora,
        });
        return responder(respuesta, 201, creada);
      }

      if (ruta === '/notificaciones' && metodo === 'GET') {
        const estado = url.searchParams.get('estado');
        const limite = enteroDeTexto(url.searchParams.get('limite'), 'limite', LIMITE_POR_DEFECTO);
        const filas =
          estado === null
            ? base.prepare('SELECT * FROM notificacion ORDER BY id DESC LIMIT ?').all(limite)
            : base.prepare('SELECT * FROM notificacion WHERE estado = ? ORDER BY id DESC LIMIT ?').all(estado, limite);
        return responder(respuesta, 200, { notificaciones: filas.map(presentarNotificacion) });
      }

      const detalle = ruta.match(/^\/notificaciones\/([^/]+)$/);
      if (detalle !== null && metodo === 'GET') {
        const id = enteroDeTexto(detalle[1], 'id');
        const fila = base.prepare('SELECT * FROM notificacion WHERE id = ?').get(id);
        if (fila === undefined) {
          throw new ErrorHttp(404, 'no_encontrado', `No existe la notificacion con id ${id}.`);
        }
        return responder(respuesta, 200, {
          notificacion: presentarNotificacion(fila),
          intentos: intentosDe(base, id),
        });
      }

      const intento = ruta.match(/^\/notificaciones\/([^/]+)\/intentos$/);
      if (intento !== null && metodo === 'POST') {
        const id = enteroDeTexto(intento[1], 'id');
        const resultado = await intentar(base, id, {
          adaptador: (filaCanal) => adaptadorDelCanal(adaptadores, filaCanal),
          politica,
          ahora,
        });
        if (resultado.omitido) {
          throw new ErrorHttp(409, 'estado_final', resultado.detalle);
        }
        return responder(respuesta, 200, resultado);
      }

      if (ruta === '/procesar' && metodo === 'POST') {
        const cuerpo = peticion.headers['content-length'] === '0' ? {} : await leerCuerpo(peticion);
        const limite = enteroDeTexto(cuerpo.limite, 'limite', LIMITE_POR_DEFECTO);
        const resultado = await procesarPendientes(base, {
          adaptador: (filaCanal) => adaptadorDelCanal(adaptadores, filaCanal),
          politica,
          ahora,
          limite,
        });
        return responder(respuesta, 200, resultado);
      }

      if (ruta === '/carta-muerta' && metodo === 'GET') {
        return responder(respuesta, 200, { notificaciones: cartaMuerta(base).map(presentarNotificacion) });
      }

      throw new ErrorHttp(404, 'ruta_desconocida', `No existe la ruta ${metodo} ${ruta}.`);
    } catch (error) {
      const httpError = comoErrorHttp(error);
      if (respuesta.headersSent) {
        respuesta.end();
        return;
      }
      responder(respuesta, httpError.estado, {
        error: { codigo: httpError.codigo, mensaje: httpError.message },
      });
    }
  };
}

/**
 * Crea el servidor HTTP sin ponerlo a escuchar.
 * `adaptadores` puede ser un mapa por tipo o por nombre de canal, o una
 * funcion que recibe la fila de `canal` y devuelve el adaptador.
 */
export function crearServidor({ base, politica, adaptadores = {}, ahora = null } = {}) {
  if (base === undefined || base === null) {
    throw new Error('La API necesita una base abierta.');
  }
  if (politica === undefined || typeof politica.esperaMs !== 'function') {
    throw new Error('La API necesita una politica de reintento.');
  }
  return http.createServer(armarManejador({ base, politica, adaptadores, ahora }));
}

/* --------------------------------------------------------------------- CLI */

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const { abrirBase } = await import('./esquema.js');
  const { politicaDeReintento } = await import('./cola.js');

  const puerto = Number(process.env.PORT ?? 3000);
  const base = abrirBase(process.env.BASE_DE_DATOS ?? 'notificaciones.db');
  const servidor = crearServidor({
    base,
    politica: politicaDeReintento({
      maxIntentos: Number(process.env.MAX_INTENTOS ?? 4),
      esperaBaseMs: Number(process.env.ESPERA_BASE_MS ?? 30_000),
      factor: 2,
    }),
  });
  servidor.listen(puerto, '127.0.0.1', () => {
    process.stdout.write(`Servicio de notificaciones en http://127.0.0.1:${puerto}\n`);
  });
}
