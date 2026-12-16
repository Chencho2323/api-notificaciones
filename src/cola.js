// Cola de notificaciones: encola el mensaje, lo intenta entregar, programa el
// reintento con espera creciente y manda a carta muerta lo que ya no tiene
// sentido reintentar.
//
// Reglas del ciclo:
// - Cada notificacion arranca en `pendiente` y se puede tomar cuando su
//   `proximo_intento_en` ya paso (o es nulo).
// - Un intento fallido deja la notificacion en `fallida` con la proxima hora
//   calculada por la politica de espera creciente.
// - Al agotar los intentos, o ante un error de configuracion del canal, pasa a
//   `carta_muerta` y deja de tomarse.
// - Un intento exitoso deja la notificacion en `enviada` y no se vuelve a tocar.

import { renderizar } from './plantillas.js';

export const ESTADOS_DE_NOTIFICACION = ['pendiente', 'enviada', 'fallida', 'carta_muerta'];

const LIMITE_POR_DEFECTO = 50;

/** Error de uso de la cola, con el prefijo que espera quien la llama. */
function errorCola(mensaje) {
  return new Error(`Cola invalida: ${mensaje}`);
}

/** Entero positivo, o error con el nombre del campo. */
function enteroPositivo(valor, campo) {
  if (!Number.isInteger(valor) || valor <= 0) {
    throw errorCola(`el campo ${campo} debe ser un entero mayor que cero.`);
  }
  return valor;
}

/** Numero no negativo y finito. */
function numeroNoNegativo(valor, campo) {
  if (typeof valor !== 'number' || !Number.isFinite(valor) || valor < 0) {
    throw errorCola(`el campo ${campo} debe ser un numero mayor o igual que cero.`);
  }
  return valor;
}

/** Normaliza la hora de trabajo a un Date. Sin valor, la hora actual. */
function aFecha(valor) {
  if (valor === null || valor === undefined) {
    return new Date();
  }
  const fecha = valor instanceof Date ? valor : new Date(valor);
  if (Number.isNaN(fecha.getTime())) {
    throw errorCola(`la hora «${valor}» no es una fecha valida.`);
  }
  return fecha;
}

/** Marca de tiempo en el mismo formato que usa el esquema SQLite. */
function marcaDeTiempo(fecha) {
  return fecha.toISOString();
}

/* --------------------------------------------------------------- politica */

/**
 * Politica de reintento con espera creciente.
 * La espera del intento `n` es `esperaBaseMs * factor^(n-1)`, recortada por
 * `esperaMaximaMs`. `desviacion` (entre 0 y 1) reparte la espera alrededor del
 * valor calculado para que una caida del canal no reencolome todo a la vez.
 */
export function politicaDeReintento({
  maxIntentos = 4,
  esperaBaseMs = 1_000,
  factor = 2,
  esperaMaximaMs = 300_000,
  desviacion = 0,
} = {}) {
  enteroPositivo(maxIntentos, 'maxIntentos');
  enteroPositivo(esperaBaseMs, 'esperaBaseMs');
  enteroPositivo(esperaMaximaMs, 'esperaMaximaMs');
  numeroNoNegativo(desviacion, 'desviacion');
  if (desviacion > 1) {
    throw errorCola('el campo desviacion no puede pasar de 1.');
  }
  if (typeof factor !== 'number' || !Number.isFinite(factor) || factor < 1) {
    throw errorCola('el campo factor debe ser un numero mayor o igual que uno.');
  }

  const politica = {
    maxIntentos,
    esperaBaseMs,
    factor,
    esperaMaximaMs,
    desviacion,

    /** Espera en milisegundos antes del intento `numero`. */
    esperaMs(numero, azar = Math.random) {
      enteroPositivo(numero, 'numero');
      const cruda = esperaBaseMs * factor ** (numero - 1);
      const tope = Math.min(cruda, esperaMaximaMs);
      if (desviacion === 0) {
        return Math.round(tope);
      }
      const valor = Number(azar());
      if (!Number.isFinite(valor)) {
        throw errorCola('la funcion de azar debe devolver un numero.');
      }
      const proporcion = Math.min(Math.max(valor, 0), 1);
      return Math.round(tope * (1 - desviacion) + tope * desviacion * 2 * proporcion);
    },
  };
  return Object.freeze(politica);
}

/* ----------------------------------------------------------------- encolar */

/** Lee la plantilla por id o explica por que no sirve. */
function plantillaPorId(base, plantillaId) {
  const fila = base.prepare('SELECT * FROM plantilla WHERE id = ?').get(plantillaId);
  if (fila === undefined) {
    throw errorCola(`no existe la plantilla con id ${plantillaId}.`);
  }
  return fila;
}

/** Lee el canal por id o explica por que no sirve. */
function canalPorId(base, canalId) {
  const fila = base.prepare('SELECT * FROM canal WHERE id = ?').get(canalId);
  if (fila === undefined) {
    throw errorCola(`no existe el canal con id ${canalId}.`);
  }
  return fila;
}

/**
 * Encola una notificacion en estado `pendiente`.
 * `variables` se guarda tal cual para renderizar en el momento del envio y
 * para que el reintento use los mismos datos que el primer intento.
 */
export function encolar(base, { plantillaId, canalId, destinatario, variables = {}, ahora = null } = {}) {
  enteroPositivo(plantillaId, 'plantillaId');
  enteroPositivo(canalId, 'canalId');
  if (typeof destinatario !== 'string' || destinatario.trim() === '') {
    throw errorCola('el destinatario no puede estar vacio.');
  }
  if (variables === null || typeof variables !== 'object' || Array.isArray(variables)) {
    throw errorCola('las variables deben ser un objeto.');
  }

  plantillaPorId(base, plantillaId);
  canalPorId(base, canalId);

  const momento = marcaDeTiempo(aFecha(ahora));
  const resultado = base
    .prepare(
      `INSERT INTO notificacion (plantilla_id, canal_id, destinatario, variables_json, estado, creado_en, actualizado_en)
       VALUES (?, ?, ?, ?, 'pendiente', ?, ?)`,
    )
    .run(plantillaId, canalId, destinatario.trim(), JSON.stringify(variables), momento, momento);

  return {
    id: Number(resultado.lastInsertRowid),
    estado: 'pendiente',
    destinatario: destinatario.trim(),
    creadoEn: momento,
  };
}

/* -------------------------------------------------------------- pendientes */

/**
 * Notificaciones listas para un intento: pendientes o fallidas cuya hora de
 * reintento ya llego, en orden de llegada.
 */
export function tomarPendientes(base, { ahora = null, limite = LIMITE_POR_DEFECTO } = {}) {
  enteroPositivo(limite, 'limite');
  const momento = marcaDeTiempo(aFecha(ahora));
  return base
    .prepare(
      `SELECT * FROM notificacion
        WHERE estado IN ('pendiente', 'fallida')
          AND (proximo_intento_en IS NULL OR proximo_intento_en <= ?)
        ORDER BY COALESCE(proximo_intento_en, creado_en), id
        LIMIT ?`,
    )
    .all(momento, limite);
}

/** Numero del intento que sigue para una notificacion. */
export function siguienteNumeroDeIntento(base, notificacionId) {
  enteroPositivo(notificacionId, 'notificacionId');
  const fila = base
    .prepare('SELECT COALESCE(MAX(numero), 0) AS ultimo FROM intento WHERE notificacion_id = ?')
    .get(notificacionId);
  return Number(fila.ultimo) + 1;
}

/* ------------------------------------------------------------------ intento */

/** Resuelve el adaptador: objeto listo o funcion que lo construye por canal. */
function resolverAdaptador(adaptador, filaCanal) {
  const resuelto = typeof adaptador === 'function' ? adaptador(filaCanal) : adaptador;
  if (resuelto === null || typeof resuelto !== 'object' || typeof resuelto.enviar !== 'function') {
    throw errorCola('hace falta un adaptador con el metodo enviar.');
  }
  return resuelto;
}

/** Un error de configuracion no se arregla reintentando. */
function esErrorDeConfiguracion(error) {
  return /^Canal invalido/.test(String(error?.message ?? ''));
}

/** Deja la notificacion en un estado final y anota la hora del cambio. */
function cerrarNotificacion(base, id, estado, momento, proximoIntentoEn = null) {
  base
    .prepare('UPDATE notificacion SET estado = ?, proximo_intento_en = ?, actualizado_en = ? WHERE id = ?')
    .run(estado, proximoIntentoEn, momento, id);
}

/**
 * Ejecuta un intento de entrega de una notificacion.
 * Registra el intento con su numero, mueve el estado y, si falla, deja la hora
 * del proximo intento. Devuelve el resumen del intento.
 */
export async function intentar(base, notificacionId, { adaptador, politica, ahora = null } = {}) {
  enteroPositivo(notificacionId, 'notificacionId');
  if (politica === undefined || typeof politica.esperaMs !== 'function') {
    throw errorCola('hace falta una politica de reintento.');
  }

  const notificacion = base.prepare('SELECT * FROM notificacion WHERE id = ?').get(notificacionId);
  if (notificacion === undefined) {
    throw errorCola(`no existe la notificacion con id ${notificacionId}.`);
  }
  if (notificacion.estado === 'enviada' || notificacion.estado === 'carta_muerta') {
    return {
      id: notificacionId,
      numero: null,
      estado: notificacion.estado,
      exitoso: notificacion.estado === 'enviada',
      omitido: true,
      referencia: null,
      detalle: `La notificacion ya esta en estado ${notificacion.estado}.`,
      proximoIntentoEn: null,
    };
  }

  const canal = canalPorId(base, notificacion.canal_id);
  if (Number(canal.activo) !== 1) {
    throw errorCola(`el canal «${canal.nombre}» esta inactivo.`);
  }
  const plantilla = plantillaPorId(base, notificacion.plantilla_id);
  const variables = JSON.parse(notificacion.variables_json);
  const contenido = {
    destinatario: notificacion.destinatario,
    asunto: plantilla.asunto === null ? null : renderizar(plantilla.asunto, variables),
    cuerpo: renderizar(plantilla.cuerpo, variables),
  };

  const numero = siguienteNumeroDeIntento(base, notificacionId);
  const momento = aFecha(ahora);
  const marca = marcaDeTiempo(momento);

  let resultado;
  let permanente = false;
  try {
    const envio = await resolverAdaptador(adaptador, canal).enviar(contenido);
    resultado = {
      exitoso: envio?.exitoso === true,
      referencia: envio?.referencia ?? null,
      detalle: envio?.detalle ?? null,
    };
  } catch (error) {
    permanente = esErrorDeConfiguracion(error);
    resultado = { exitoso: false, referencia: null, detalle: error?.message ?? String(error) };
  }

  const detalle =
    typeof resultado.detalle === 'string' && resultado.detalle !== ''
      ? resultado.detalle
      : resultado.exitoso
        ? 'Entrega aceptada.'
        : 'La entrega fallo sin detalle.';

  base
    .prepare('INSERT INTO intento (notificacion_id, numero, estado, detalle, creado_en) VALUES (?, ?, ?, ?, ?)')
    .run(notificacionId, numero, resultado.exitoso ? 'exitoso' : 'fallido', detalle, marca);

  if (resultado.exitoso) {
    cerrarNotificacion(base, notificacionId, 'enviada', marca);
    return {
      id: notificacionId,
      numero,
      estado: 'enviada',
      exitoso: true,
      omitido: false,
      referencia: resultado.referencia,
      detalle,
      proximoIntentoEn: null,
    };
  }

  const agotado = numero >= politica.maxIntentos;
  if (agotado || permanente) {
    cerrarNotificacion(base, notificacionId, 'carta_muerta', marca);
    const motivo = permanente ? 'error de configuracion' : `agoto ${politica.maxIntentos} intento(s)`;
    return {
      id: notificacionId,
      numero,
      estado: 'carta_muerta',
      exitoso: false,
      omitido: false,
      referencia: null,
      detalle: `${detalle} Paso a carta muerta: ${motivo}.`,
      proximoIntentoEn: null,
    };
  }

  const proximo = new Date(momento.getTime() + politica.esperaMs(numero));
  const proximoIntentoEn = marcaDeTiempo(proximo);
  cerrarNotificacion(base, notificacionId, 'fallida', marca, proximoIntentoEn);
  return {
    id: notificacionId,
    numero,
    estado: 'fallida',
    exitoso: false,
    omitido: false,
    referencia: null,
    detalle,
    proximoIntentoEn,
  };
}

/* -------------------------------------------------------------------- lote */

/**
 * Atiende una tanda de notificaciones listas. No espera dentro: el reintento
 * queda agendado en `proximo_intento_en` y lo toma la siguiente pasada.
 */
export async function procesarPendientes(
  base,
  { adaptador, politica, ahora = null, limite = LIMITE_POR_DEFECTO } = {},
) {
  const pendientes = tomarPendientes(base, { ahora, limite });
  const resultados = [];
  for (const fila of pendientes) {
    resultados.push(await intentar(base, Number(fila.id), { adaptador, politica, ahora }));
  }
  return {
    tomadas: pendientes.length,
    enviadas: resultados.filter((r) => r.estado === 'enviada').length,
    fallidas: resultados.filter((r) => r.estado === 'fallida').length,
    cartasMuertas: resultados.filter((r) => r.estado === 'carta_muerta').length,
    resultados,
  };
}

/* ------------------------------------------------------------ carta muerta */

/** Notificaciones que agotaron sus reintentos, de la mas vieja a la mas nueva. */
export function cartaMuerta(base) {
  return base
    .prepare("SELECT * FROM notificacion WHERE estado = 'carta_muerta' ORDER BY actualizado_en, id")
    .all();
}

/** Intentos registrados de una notificacion, en orden. */
export function intentosDe(base, notificacionId) {
  enteroPositivo(notificacionId, 'notificacionId');
  return base
    .prepare('SELECT * FROM intento WHERE notificacion_id = ? ORDER BY numero')
    .all(notificacionId);
}
