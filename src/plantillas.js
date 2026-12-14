// Motor de plantillas: guarda versiones por clave y rellena las variables
// `{{ nombre }}` del asunto y del cuerpo. Una version nueva no pisa la
// anterior: la notificacion encolada conserva la version con la que salio.

const PATRON_VARIABLE = /\{\{\s*([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*)\s*\}\}/g;

/** Convierte el nombre de una columna en error legible. */
function errorPlantilla(mensaje) {
  return new Error(`Plantilla invalida: ${mensaje}`);
}

/** Valida la clave: sin espacios, sin vacios. */
function validarClave(clave) {
  if (typeof clave !== 'string' || clave.trim() === '') {
    throw errorPlantilla('la clave no puede estar vacia.');
  }
  if (/\s/.test(clave)) {
    throw errorPlantilla(`la clave «${clave}» no admite espacios.`);
  }
  return clave.trim();
}

/** Valida un numero de version entero y positivo. */
function validarVersion(version) {
  if (!Number.isInteger(version) || version <= 0) {
    throw errorPlantilla(`la version «${version}» debe ser un entero mayor que cero.`);
  }
  return version;
}

/** Texto obligatorio para el cuerpo, opcional para el asunto. */
function validarTexto(valor, campo, obligatorio) {
  if (valor === undefined || valor === null || valor === '') {
    if (obligatorio) {
      throw errorPlantilla(`el campo ${campo} es obligatorio.`);
    }
    return null;
  }
  if (typeof valor !== 'string') {
    throw errorPlantilla(`el campo ${campo} debe ser texto.`);
  }
  return valor;
}

/** Nombres de variables que aparecen en un texto, sin repetir y en orden. */
export function variablesDe(texto) {
  if (typeof texto !== 'string') {
    return [];
  }
  const vistas = new Set();
  for (const coincidencia of texto.matchAll(PATRON_VARIABLE)) {
    vistas.add(coincidencia[1]);
  }
  return [...vistas];
}

/** Busca un valor con ruta punteada: `cliente.nombre` recorre el objeto. */
function resolver(variables, ruta) {
  let actual = variables;
  for (const parte of ruta.split('.')) {
    if (actual === null || typeof actual !== 'object' || !(parte in actual)) {
      return undefined;
    }
    actual = actual[parte];
  }
  return actual;
}

/**
 * Rellena las variables de un texto.
 * Lanza error si falta alguna o si el valor no es escalar, para no mandar
 * un «undefined» al destinatario.
 */
export function renderizar(texto, variables = {}) {
  if (typeof texto !== 'string') {
    throw errorPlantilla('el texto a renderizar debe ser una cadena.');
  }
  if (variables === null || typeof variables !== 'object' || Array.isArray(variables)) {
    throw errorPlantilla('las variables deben ser un objeto.');
  }

  const faltantes = [];
  const cuerpo = texto.replace(PATRON_VARIABLE, (_, ruta) => {
    const valor = resolver(variables, ruta);
    if (valor === undefined || valor === null || valor === '') {
      faltantes.push(ruta);
      return '';
    }
    if (typeof valor === 'object') {
      throw errorPlantilla(`la variable «${ruta}» debe ser un valor simple, no un objeto.`);
    }
    return String(valor);
  });

  if (faltantes.length > 0) {
    throw new Error(`Faltan variables para la plantilla: ${faltantes.join(', ')}.`);
  }
  return cuerpo;
}

/**
 * Guarda una version nueva de una plantilla.
 * La version se calcula sola (la ultima mas uno) salvo que se pase explicita.
 * Devuelve la fila guardada.
 */
export function guardarPlantilla(base, { clave, cuerpo, asunto = null, version = null }) {
  const claveLimpia = validarClave(clave);
  const cuerpoLimpio = validarTexto(cuerpo, 'cuerpo', true);
  const asuntoLimpio = validarTexto(asunto, 'asunto', false);

  let numero;
  if (version === null || version === undefined) {
    const fila = base
      .prepare('SELECT COALESCE(MAX(version), 0) AS ultima FROM plantilla WHERE clave = ?')
      .get(claveLimpia);
    numero = Number(fila.ultima) + 1;
  } else {
    numero = validarVersion(version);
  }

  const resultado = base
    .prepare('INSERT INTO plantilla (clave, version, asunto, cuerpo) VALUES (?, ?, ?, ?)')
    .run(claveLimpia, numero, asuntoLimpio, cuerpoLimpio);

  return {
    id: Number(resultado.lastInsertRowid),
    clave: claveLimpia,
    version: numero,
    asunto: asuntoLimpio,
    cuerpo: cuerpoLimpio,
  };
}

/**
 * Trae una plantilla por clave. Sin version devuelve la ultima; con version,
 * exactamente esa. Si no existe, devuelve null.
 */
export function obtenerPlantilla(base, clave, version = null) {
  const claveLimpia = validarClave(clave);
  if (version === null || version === undefined) {
    return (
      base
        .prepare('SELECT * FROM plantilla WHERE clave = ? ORDER BY version DESC LIMIT 1')
        .get(claveLimpia) ?? null
    );
  }
  return (
    base
      .prepare('SELECT * FROM plantilla WHERE clave = ? AND version = ?')
      .get(claveLimpia, validarVersion(version)) ?? null
  );
}

/** Lista todas las versiones de una clave, de la mas nueva a la mas vieja. */
export function versionesDe(base, clave) {
  const claveLimpia = validarClave(clave);
  return base
    .prepare('SELECT * FROM plantilla WHERE clave = ? ORDER BY version DESC')
    .all(claveLimpia);
}

/**
 * Obtiene la plantilla y devuelve su asunto y su cuerpo ya renderizados.
 * Es la puerta que usara la cola antes de encolar una notificacion.
 */
export function renderizarPlantilla(base, clave, variables = {}, version = null) {
  const plantilla = obtenerPlantilla(base, clave, version);
  if (plantilla === null) {
    const detalle = version === null || version === undefined ? '' : ` en la version ${version}`;
    throw new Error(`No existe la plantilla «${clave}»${detalle}.`);
  }
  return {
    clave: plantilla.clave,
    version: plantilla.version,
    asunto: plantilla.asunto === null ? null : renderizar(plantilla.asunto, variables),
    cuerpo: renderizar(plantilla.cuerpo, variables),
  };
}
