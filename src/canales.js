// Adaptadores de canal: traducen una notificacion ya renderizada al protocolo
// de cada medio. Los tres comparten la misma interfaz, para que la cola no
// sepa si el mensaje sale por HTTP, por correo o por SMS.
//
// Interfaz de un adaptador:
//   tipo                     'webhook' | 'correo' | 'sms'
//   validarDestinatario(val) lanza error si el destino no sirve para el medio
//   enviar({ destinatario, asunto, cuerpo })
//       devuelve { exitoso, referencia, detalle }
//
// Un fallo de entrega no lanza: devuelve `exitoso: false` con el detalle, que
// es lo que la cola necesita para contar el intento y reintentar. Los errores
// de configuracion (url ausente, transporte ausente, tipo desconocido) si
// lanzan, porque no se arreglan reintentando.

export const TIPOS_DE_CANAL = ['webhook', 'correo', 'sms'];

// Un correo razonable: algo@dominio con punto y al menos dos letras finales.
const PATRON_CORREO = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// Telefono en formato internacional flexible: digitos, espacios, guiones y
// un mas inicial opcional. Entre 6 y 20 caracteres utiles.
const PATRON_TELEFONO = /^\+?[0-9][0-9\s-]{4,18}[0-9]$/;

const ESPERA_POR_DEFECTO_MS = 10_000;

/** Error de configuracion del adaptador, no de entrega. */
function errorCanal(mensaje) {
  return new Error(`Canal invalido: ${mensaje}`);
}

/** Texto obligatorio y no vacio. */
function textoObligatorio(valor, campo) {
  if (typeof valor !== 'string' || valor.trim() === '') {
    throw errorCanal(`el campo ${campo} no puede estar vacio.`);
  }
  return valor.trim();
}

/** Valida que el cuerpo del envio venga completo. */
function normalizarEnvio(envio) {
  if (envio === null || typeof envio !== 'object') {
    throw errorCanal('el envio debe ser un objeto con destinatario, asunto y cuerpo.');
  }
  return {
    destinatario: textoObligatorio(envio.destinatario, 'destinatario'),
    asunto: typeof envio.asunto === 'string' ? envio.asunto : null,
    cuerpo: textoObligatorio(envio.cuerpo, 'cuerpo'),
  };
}

/* ------------------------------------------------------------------ webhook */

/**
 * Adaptador de webhook: hace un POST JSON al destino.
 * Opciones: `url` (obligatoria), `encabezados` extra, `esperaMs` y `fetch`
 * inyectable para las pruebas.
 */
function adaptadorWebhook({ url, encabezados = {}, esperaMs = ESPERA_POR_DEFECTO_MS, fetch = globalThis.fetch } = {}) {
  const destino = textoObligatorio(url, 'url');
  let analizada;
  try {
    analizada = new URL(destino);
  } catch {
    throw errorCanal(`la url «${destino}» no es valida.`);
  }
  if (analizada.protocol !== 'http:' && analizada.protocol !== 'https:') {
    throw errorCanal(`la url «${destino}» debe empezar por http o https.`);
  }
  if (typeof fetch !== 'function') {
    throw errorCanal('este runtime no trae fetch; pase uno en las opciones.');
  }
  if (!Number.isInteger(esperaMs) || esperaMs <= 0) {
    throw errorCanal(`la espera «${esperaMs}» debe ser un entero de milisegundos.`);
  }

  return {
    tipo: 'webhook',
    url: destino,

    validarDestinatario(valor) {
      // El destinatario de un webhook es una etiqueta del sistema que escucha,
      // no una direccion: basta con que venga.
      return textoObligatorio(valor, 'destinatario');
    },

    async enviar(envio) {
      const datos = normalizarEnvio(envio);
      const cuerpo = JSON.stringify({
        destinatario: datos.destinatario,
        asunto: datos.asunto,
        cuerpo: datos.cuerpo,
      });
      const señal = AbortSignal.timeout(esperaMs);

      let respuesta;
      try {
        respuesta = await fetch(destino, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...encabezados },
          body: cuerpo,
          signal: señal,
        });
      } catch (error) {
        const motivo = error?.name === 'TimeoutError' ? `sin respuesta en ${esperaMs} ms` : error.message;
        return { exitoso: false, referencia: null, detalle: `No se pudo contactar el webhook: ${motivo}.` };
      }

      if (!respuesta.ok) {
        return {
          exitoso: false,
          referencia: null,
          detalle: `El webhook respondio ${respuesta.status} ${respuesta.statusText ?? ''}`.trim() + '.',
        };
      }

      const referencia = respuesta.headers?.get?.('x-referencia') ?? `http-${respuesta.status}`;
      return { exitoso: true, referencia, detalle: `Webhook aceptado con estado ${respuesta.status}.` };
    },
  };
}

/* ------------------------------------------------------------------- correo */

/**
 * Adaptador de correo. El envio real lo hace un transporte inyectado con la
 * forma `async ({ de, para, asunto, cuerpo }) => referencia`. Asi el servicio
 * no arrastra un cliente SMTP ni credenciales dentro del repositorio.
 */
function adaptadorCorreo({ transporte, de = null } = {}) {
  if (typeof transporte !== 'function') {
    throw errorCanal('el canal de correo necesita un transporte para enviar.');
  }
  const remitente = de === null ? null : textoObligatorio(de, 'de');

  return {
    tipo: 'correo',

    validarDestinatario(valor) {
      const correo = textoObligatorio(valor, 'destinatario');
      if (!PATRON_CORREO.test(correo)) {
        throw errorCanal(`«${correo}» no parece una direccion de correo.`);
      }
      return correo;
    },

    async enviar(envio) {
      const datos = normalizarEnvio(envio);
      const para = this.validarDestinatario(datos.destinatario);
      try {
        const referencia = await transporte({
          de: remitente,
          para,
          asunto: datos.asunto,
          cuerpo: datos.cuerpo,
        });
        return {
          exitoso: true,
          referencia: referencia ?? null,
          detalle: `Correo aceptado por el transporte para ${para}.`,
        };
      } catch (error) {
        return { exitoso: false, referencia: null, detalle: `El transporte rechazo el correo: ${error.message}` };
      }
    },
  };
}

/* ---------------------------------------------------------------------- sms */

/**
 * Adaptador de SMS simulado. No sale a ninguna red: deja el mensaje en una
 * bandeja en memoria para poder revisarlo y devuelve una referencia estable.
 * Sirve para desarrollo y para las pruebas de la cola.
 */
function adaptadorSmsSimulado({ bandeja = [] } = {}) {
  if (!Array.isArray(bandeja)) {
    throw errorCanal('la bandeja del SMS simulado debe ser una lista.');
  }
  let consecutivo = 0;

  return {
    tipo: 'sms',
    simulado: true,
    bandeja,

    validarDestinatario(valor) {
      const telefono = textoObligatorio(valor, 'destinatario');
      if (!PATRON_TELEFONO.test(telefono)) {
        throw errorCanal(`«${telefono}» no parece un numero de telefono.`);
      }
      return telefono;
    },

    async enviar(envio) {
      const datos = normalizarEnvio(envio);
      const telefono = this.validarDestinatario(datos.destinatario);
      consecutivo += 1;
      const referencia = `sms-simulado-${consecutivo}`;
      bandeja.push({
        referencia,
        destinatario: telefono,
        cuerpo: datos.cuerpo,
        enviado_en: new Date().toISOString(),
      });
      return {
        exitoso: true,
        referencia,
        detalle: `SMS simulado entregado a ${telefono}.`,
      };
    },
  };
}

/* ---------------------------------------------------------------- fabrica */

/**
 * Crea un adaptador a partir del tipo y de su configuracion.
 * `crearAdaptador('webhook', { url })` equivale a lo que la cola hace al leer
 * la tabla `canal`, donde la configuracion vive fuera de la base.
 */
export function crearAdaptador(tipo, opciones = {}) {
  switch (tipo) {
    case 'webhook':
      return adaptadorWebhook(opciones);
    case 'correo':
      return adaptadorCorreo(opciones);
    case 'sms':
      return adaptadorSmsSimulado(opciones);
    default:
      throw errorCanal(`el tipo «${tipo}» no existe; use ${TIPOS_DE_CANAL.join(', ')}.`);
  }
}

/**
 * Atajo para la cola: recibe la fila de `canal` y la configuracion del
 * adaptador. Comprueba que el tipo de la fila coincida con el del adaptador.
 */
export function adaptadorParaCanal(filaCanal, opciones = {}) {
  if (filaCanal === null || typeof filaCanal !== 'object') {
    throw errorCanal('hace falta la fila de la tabla canal.');
  }
  if (!TIPOS_DE_CANAL.includes(filaCanal.tipo)) {
    throw errorCanal(`la fila trae el tipo «${filaCanal.tipo}», que no se reconoce.`);
  }
  return crearAdaptador(filaCanal.tipo, opciones);
}
